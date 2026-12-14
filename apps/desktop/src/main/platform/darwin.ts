/*
 * macOS: the OS owns the shell process.
 *
 * fileproviderd loads the extension when it decides to, so nothing here starts
 * or stops it. Bringing the mount up means registering a domain, which is an
 * entitled call this process cannot make, so a signed helper bundle inside the
 * app makes it. One `NSFileProviderManager.add` creates, renames, unhides and
 * reconnects, so start never branches on the current state.
 */

import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DesktopConfig } from '../config'
import { log } from '../log'
import { agentInstalled, finderAgentPath, runAgent } from './agent'
import type {
  PlatformIntegration,
  ShellConfig,
  ShellPaths,
  ShellState,
  StartOptions,
  StopOptions,
} from './types'

/** How long a quit waits on the helper. It is not cancelled, so a slow hide
 * still lands, just after the app is gone. */
const HIDE_TIMEOUT_MS = 2_000

/**
 * How long `start` waits before each further register when the last one did
 * not stick, or failed in a `start` asked to retry failures, 10s in all. A
 * register can report success and still be missing from the next `list`.
 * That has been seen at launch a few seconds after the same identifier was
 * unregistered, and is taken to be fileproviderd dropping a domain it is
 * still tearing down. Without a retry the folder stays missing, or
 * disconnected after a daemon restart, until the app is next launched.
 */
const REGISTER_RETRY_DELAYS_MS = [1_000, 2_000, 3_000, 4_000]

/**
 * Where the sandboxed extension and the daemon meet.
 *
 * Inside its sandbox the extension's home directory *is* this path, so it opens
 * `provider.sock` directly. From outside the container has to be addressed in
 * full, and the two must agree or Finder silently serves its last cache.
 */
function extensionContainer(extensionBundleId: string): string {
  return join(homedir(), 'Library', 'Containers', extensionBundleId, 'Data')
}

/**
 * The mount is named `<app>-<domain display name>`, and the app part comes from
 * the bundle, so matching on the domain suffix is what finds it. The system
 * strips whitespace from both halves, so "Sia Storage Dev" lands on disk as
 * "SiaStorageDev" and a literal comparison never matches.
 */
function findMount(displayName: string): string | null {
  const root = join(homedir(), 'Library', 'CloudStorage')
  const suffix = `-${displayName.replace(/\s+/g, '')}`
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    // The directory does not exist until something mounts, and is unreadable
    // if the user denied access to it. Both mean no mount, not a failure.
    return null
  }
  for (const entry of entries) {
    if (entry.endsWith(suffix)) return join(root, entry)
  }
  return null
}

/**
 * Awaited to completion rather than left running, because sign-out wipes the
 * library as soon as this returns and the two overlapping would have the
 * system reading a database being deleted under it.
 *
 * False when the system still has the domain, which the caller must treat as
 * a reason not to wipe. Removing is what deletes the system's copy, so a
 * sign-out that wiped anyway would leave that copy holding the account's
 * file names and downloaded contents with nothing left to explain it.
 */
async function removeDomain(domainId: string): Promise<boolean> {
  try {
    const { preserved } = await runAgent(['unregister', domainId])
    // The system keeps local changes it could not sync anywhere it likes, and
    // says where only here.
    if (preserved) log.info('mount', 'unsynced_changes_preserved', { path: preserved })
    return true
  } catch (e) {
    log.error('mount', 'unregister_failed', { error: e as Error })
    return false
  }
}

/** The helper waits up to 20s of its own (`agent.ts`), and a quit that hangs
 *  that long is worse than a folder that lingers, so this gives up first. */
async function hideDomain(domainId: string): Promise<void> {
  const hide = runAgent(['hide', domainId]).catch((e) =>
    log.error('mount', 'agent_failed', { error: e as Error }),
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    hide,
    new Promise((resolve) => {
      timer = setTimeout(resolve, HIDE_TIMEOUT_MS)
    }),
  ])
  clearTimeout(timer)
}

export function createDarwinIntegration(
  retryDelaysMs: readonly number[] = REGISTER_RETRY_DELAYS_MS,
): PlatformIntegration {
  let state: ShellState = 'absent'
  let displayName: string | null = null
  let domainId: string | null = null
  /** Whether the last `start` confirmed the domain is registered. */
  let registered = false
  /** False when the last `start` registered the domain but could not list
   *  domains to confirm it. */
  let confirmed = true
  /** The `start` still running, which `stop` waits out. */
  let starting: Promise<void> | null = null
  /** Set by `stop`, so a `start` waiting to register again gives up. */
  let stopping = false
  /** Ends the wait between registers early, when `stop` is called during it. */
  let wake: (() => void) | null = null

  function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms)
      function done() {
        clearTimeout(timer)
        wake = null
        resolve()
      }
      wake = done
    })
  }

  /** Whether the system lists the domain, or null when it could not be asked. */
  async function listed(id: string): Promise<boolean | null> {
    try {
      const { domains } = await runAgent(['list'])
      return domains?.includes(id) ?? false
    } catch (e) {
      log.error('mount', 'agent_failed', { error: e as Error })
      return null
    }
  }

  /**
   * `keep` is a start over a domain an earlier start registered, which is a
   * remount after the daemon restarted.
   */
  async function register(config: ShellConfig, opts: StartOptions, keep: boolean): Promise<void> {
    /** Whether a `list` after a register left the domain out. */
    let leftOut = false
    for (let attempt = 1; ; attempt++) {
      let failed = false
      try {
        await runAgent(['register', config.domainId, config.displayName])
      } catch (e) {
        log.error('mount', 'agent_failed', { error: e as Error, attempt })
        failed = true
      }
      // A quit waits on this loop, and the `list` below can take the helper's
      // whole 20s timeout. The quit hides the domain whatever it would find.
      if (!failed && stopping) {
        log.info('mount', 'register_abandoned', { domainId: config.domainId, attempt })
        break
      }
      if (!failed) {
        // Asked, not assumed: a register that reports success and does not
        // stick leaves the last directory behind, which would read as a live
        // mount.
        const stuck = await listed(config.domainId)
        if (stuck === null) {
          // The confirmation failed, not the registration, so this is unknown
          // rather than failed and `findMount` can still settle it later.
          confirmed = false
          break
        }
        if (stuck) {
          registered = true
          if (attempt > 1) {
            log.info('mount', 'register_stuck', { domainId: config.domainId, attempt })
          }
          break
        }
        leftOut = true
      }
      const reason = failed ? 'agent_failed' : 'did_not_stick'
      const delayMs = retryDelaysMs[attempt - 1]
      if (delayMs === undefined || stopping || (failed && !opts.retryFailed)) {
        if (failed) log.error('mount', 'register_failed', { domainId: config.domainId, attempt })
        else log.error('mount', 'register_did_not_stick', { domainId: config.domainId, attempt })
        break
      }
      log.warn('mount', 'register_retry', { domainId: config.domainId, attempt, delayMs, reason })
      await pause(delayMs)
      // A quit hides the domain once this returns, and a register after the
      // hide would unhide it with nothing left to serve it.
      if (stopping) {
        log.info('mount', 'register_abandoned', { domainId: config.domainId, attempt })
        break
      }
    }
    // The helper failing does not unregister the domain, and Finder can still
    // be serving it, so a remount the helper failed keeps the registration.
    // The error state would show a working folder as unavailable, with Open
    // Folder disabled, until the app was relaunched. A `list` that left the
    // domain out shows the registration is gone, and that one is an error.
    if (!registered && keep && confirmed && !leftOut) {
      log.warn('mount', 'register_kept', { domainId: config.domainId })
      registered = true
    }
    // The system creates the directory on its own schedule, so a miss after a
    // register that stuck is still starting.
    if (registered && findMount(config.displayName)) state = 'mounted'
    else state = registered || !confirmed ? 'starting' : 'error'
  }

  return {
    shellPaths(config: DesktopConfig): ShellPaths {
      const container = extensionContainer(config.extensionBundleId)
      return {
        shellSocket: join(container, 'provider.sock'),
        handoffDir: join(container, 'handoff'),
      }
    },

    async start(config: ShellConfig, opts: StartOptions = {}) {
      if (!agentInstalled()) {
        state = 'unsupported'
        log.info('mount', 'no_domain_agent', { domainId: config.domainId })
        return
      }

      // Observable while the agent runs below, which is what the status surface
      // shows instead of reporting no mount at all.
      state = 'starting'
      const keep = registered && domainId === config.domainId
      displayName = config.displayName
      domainId = config.domainId
      registered = false
      confirmed = true
      stopping = false
      const run = register(config, opts, keep)
      starting = run
      try {
        await run
      } finally {
        if (starting === run) starting = null
      }
    },

    /**
     * Quitting hides the mount and signing out removes it.
     *
     * A folder left in Finder would be a live-looking view of a library that
     * may have nothing serving it, so both take it away. What differs is the
     * system's copy. Hiding keeps it, which is what makes a relaunch cheap and
     * leaves downloaded files on disk. Removing makes the system delete it,
     * which sign-out needs: the copy holds the account's file names and the
     * contents of everything it downloaded, and registering again would hand
     * all of it to whoever signs in next.
     */
    async stop(opts?: StopOptions) {
      stopping = true
      wake?.()
      await starting
      if (domainId && opts?.remove) {
        // Left mounted on failure so the caller can see it and hold the wipe.
        if (!(await removeDomain(domainId))) return
      } else if (domainId) {
        await hideDomain(domainId)
      } else if (opts?.remove && opts.config && agentInstalled()) {
        // Asked first, so a launch with no account does not run the helper's
        // unregister on a domain the system dropped long ago.
        const id = opts.config.domainId
        const there = await listed(id)
        if (there === null || (there && !(await removeDomain(id)))) {
          state = 'error'
          return
        }
      }
      state = 'absent'
      displayName = null
      domainId = null
      registered = false
      confirmed = true
    },

    discard: async (id) => agentInstalled() && (await removeDomain(id)),

    /**
     * Re-reads the mount rather than trusting the last answer. The system
     * creates the directory after `start` returns, and a domain removed from
     * under us would otherwise leave this reporting mounted forever.
     */
    status: () => {
      if (state === 'unsupported' || !displayName) return state
      const present = findMount(displayName) !== null
      if (state === 'starting' && present) state = 'mounted'
      else if (state === 'mounted' && !present) state = 'absent'
      return state
    },

    // Null unless mounted: the directory appears before the domain serves and
    // outlives one that failed, so its presence alone proves nothing.
    mountPath: () => (displayName && state === 'mounted' ? findMount(displayName) : null),

    // An unconfirmed register counts. `start` runs once per launch, so a null
    // here would leave the daemon recording none of Finder's copies until the
    // app is next launched.
    mount: () => {
      const agentPath = finderAgentPath()
      return domainId && (registered || !confirmed) && agentPath && existsSync(agentPath)
        ? { id: domainId, adapterConfig: agentPath }
        : null
    },
  }
}
