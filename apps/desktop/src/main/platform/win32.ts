/*
 * Windows: the shell is a program of ours.
 *
 * The folder File Explorer shows is a Cloud Files sync root, and Windows
 * loads nothing to serve one. A process has to stay connected to it, so the
 * app runs the provider in `native/windows/provider` while it runs with an
 * account, starting it once the daemon says there is one and stopping it
 * before the daemon. The provider is a Bun program, like the daemon, because
 * it reaches Windows through Bun's FFI, and the two meet on the daemon's
 * provider socket.
 *
 * The provider's standard input is how it is stopped: it exits when the pipe
 * closes, which also happens if this process dies, so none is left holding
 * the sync root against the next launch.
 */

import { app } from 'electron'
import { type ChildProcess, spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { desktopConfig } from '../config'
import { log } from '../log'
import { buildVariant, dataDir, providerLogPath } from '../paths'
import { windowsIcon } from './standardChrome'
import type { PlatformIntegration, ShellConfig, ShellState, StopOptions } from './types'

/** The provider is ready once it has registered the folder, which it does by running PowerShell. */
const READY_TIMEOUT_MS = 60_000
const EXIT_TIMEOUT_MS = 5_000
/**
 * How long the folder's removal may go without printing a line before it is
 * ended. Signing out waits on it after the tray is gone, so a PowerShell call
 * in it that never returns would leave the app unable to quit. A limit on the
 * whole removal would end one deleting a large library's files on every try,
 * so the provider prints a line before each PowerShell call and every 100
 * files and folders it removes instead. A removal ended partway goes on from
 * its record on the next try.
 */
const REMOVE_TIMEOUT_MS = 120_000
/**
 * Sim sets `SIA_REMOVE_QUIET_MS` to a few seconds, so a scenario can sign
 * out of a library whose removal runs far past it and show that the
 * provider's lines keep it going. Only the dev and test builds read it.
 */
function removeQuietMs(): number {
  const ms = Number(process.env.SIA_REMOVE_QUIET_MS)
  return ms > 0 && ['dev', 'test'].includes(buildVariant()) ? ms : REMOVE_TIMEOUT_MS
}
/**
 * How long after the provider exits it is started again. The wait doubles,
 * up to the cap, each time it exits, and goes back to the shortest once the
 * provider has stayed ready for `STEADY_MS`. One that keeps exiting soon
 * after it is ready is then not started every second, each start being a
 * rebuild of the whole folder.
 */
const RESTART_MS = 1_000
const RESTART_CAP_MS = 60_000
const STEADY_MS = 60_000

/**
 * The bundled script beside the daemon's in an installed app, where
 * `appPath` is `resources\app` and the scripts sit in `resources`, or the
 * source in a checkout.
 */
export function providerScriptPath(appPath: string, bundled: string | undefined): string {
  return bundled
    ? join(dirname(appPath), bundled)
    : join(appPath, 'native', 'windows', 'provider', 'main.ts')
}

const providerScript = () => providerScriptPath(app.getAppPath(), desktopConfig().provider)

const shellPaths = () => ({
  shellSocket: join(dataDir(), 'provider.sock'),
  handoffDir: join(dataDir(), 'handoff'),
})

/** In the user's profile folder. File Explorer's navigation pane lists it under the name it is registered with. */
export const folderFor = (config: Pick<ShellConfig, 'displayName'>) =>
  join(homedir(), config.displayName)

/** Starts the provider in one of its modes, with its errors going to its log. */
function runProvider(config: ShellConfig, mode: 'serve' | 'remove', args: string[]): ChildProcess {
  // An uninstall of an app that was never opened runs `remove` before the
  // daemon has made the data directory.
  mkdirSync(dirname(providerLogPath()), { recursive: true })
  const logFd = openSync(providerLogPath(), 'a')
  const child = spawn(
    config.runtime,
    [providerScript(), mode, folderFor(config), config.domainId, ...args],
    {
      env: {
        ...process.env,
        SIA_DATA_DIR: dataDir(),
        SIA_PROVIDER_SOCKET: shellPaths().shellSocket,
        SIA_HANDOFF_DIR: shellPaths().handoffDir,
      },
      windowsHide: true,
      stdio: ['pipe', 'pipe', logFd],
    },
  )
  closeSync(logFd)
  return child
}

/**
 * Resolves once the process has ended. `close` comes after everything it
 * wrote has been read, which `exit` can come before.
 */
const exited = (child: ChildProcess, event: 'exit' | 'close' = 'exit') =>
  new Promise<number | null>((resolve) => {
    child.once(event, resolve)
    // A runtime that cannot be started never exits.
    child.once('error', () => resolve(null))
  })

/**
 * Ends the provider and anything it started. On Windows `kill` ends only the
 * runtime, and a PowerShell it is running to register the folder would go on
 * to register it after sign-out has removed it.
 */
function killTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
      windowsHide: true,
      stdio: 'ignore',
    })
  } else {
    child.kill()
  }
}

/**
 * Has the provider take the folder down, as `teardown.ts` beside the
 * provider says. `pending` while the folder is still at its name because a
 * program has a file in it open, which the next `remove` or `serve` goes on
 * with. Ended once it has printed nothing for `timeoutMs`.
 */
export async function removeFolder(
  config: ShellConfig,
  timeoutMs: number,
): Promise<'done' | 'pending' | 'failed'> {
  const child = runProvider(config, 'remove', [])
  let timer: NodeJS.Timeout | undefined
  const code = await Promise.race([
    exited(child),
    new Promise<'timeout'>((resolve) => {
      const wait = () => {
        clearTimeout(timer)
        timer = setTimeout(() => resolve('timeout'), timeoutMs)
      }
      child.stdout?.on('data', wait)
      wait()
    }),
  ])
  child.stdout?.removeAllListeners('data')
  clearTimeout(timer)
  if (code === 'timeout') {
    killTree(child)
    log.error('mount', 'remove_timed_out', { folder: folderFor(config), timeoutMs })
    return 'failed'
  }
  if (code === 0) return 'done'
  if (code === 2) {
    log.info('mount', 'remove_pending', { folder: folderFor(config) })
    return 'pending'
  }
  log.error('mount', 'remove_failed', { folder: folderFor(config), code })
  return 'failed'
}

/** `timing` is shortened by tests. */
export function createWindowsIntegration(
  timing: {
    readyMs?: number
    restartMs?: number
    steadyMs?: number
    exitMs?: number
    removeMs?: number
  } = {},
): PlatformIntegration {
  const {
    readyMs = READY_TIMEOUT_MS,
    restartMs = RESTART_MS,
    steadyMs = STEADY_MS,
    exitMs = EXIT_TIMEOUT_MS,
    removeMs = removeQuietMs(),
  } = timing
  let state: ShellState = 'absent'
  let provider: ChildProcess | null = null
  let serving: ShellConfig | null = null
  let restart: NodeJS.Timeout | undefined
  let steady: NodeJS.Timeout | undefined
  let restartIn = restartMs

  /** Runs the provider, and resolves once it is ready, has exited, or has taken too long. */
  function run(config: ShellConfig): Promise<void> {
    state = 'starting'
    const child = runProvider(config, 'serve', [config.displayName, windowsIcon('windows')])
    provider = child
    // The provider writes only `ready` or `taken`, and a pipe may split one.
    let said = ''
    // On `close`, since `taken` is the last thing a provider writes before it
    // exits, and its exit can be seen before the word is.
    const gone = exited(child, 'close').then((code) => {
      clearTimeout(steady)
      // Still the running provider, so nothing asked it to stop.
      if (provider !== child) return
      provider = null
      state = 'error'
      // A folder with files in it has the name and is not the app's sync
      // root, which makes it the user's own. Starting again would find it
      // there again, so no start is scheduled, and the next try is the next
      // launch or the daemon coming back. A provider still taking down a
      // folder a program holds a file in exits without it, and is started
      // again below until the program lets go.
      if (said.includes('taken')) {
        log.error('mount', 'folder_taken', { folder: folderFor(config) })
        return
      }
      // With none running, a file not on the PC fails to open.
      log.error('mount', 'provider_exited', { code, startingAgainInMs: restartIn })
      restart = setTimeout(() => {
        restart = undefined
        void run(config)
      }, restartIn)
      restartIn = Math.min(restartIn * 2, RESTART_CAP_MS)
    })
    let timer: NodeJS.Timeout | undefined
    const ready = new Promise<void>((resolve) => {
      child.stdout?.on('data', (chunk: Buffer) => {
        said += chunk.toString()
        if (provider !== child || state === 'mounted' || !said.includes('ready')) return
        state = 'mounted'
        steady = setTimeout(() => {
          restartIn = restartMs
        }, steadyMs)
        resolve()
      })
      timer = setTimeout(resolve, readyMs)
    })
    return Promise.race([ready, gone]).finally(() => clearTimeout(timer))
  }

  async function stopProvider(): Promise<void> {
    clearTimeout(restart)
    clearTimeout(steady)
    restart = undefined
    const child = provider
    if (!child) return
    provider = null
    // It can have exited already and still be the provider, until everything
    // it wrote has been read. Its exit would then be waited on for good.
    if (child.exitCode !== null || child.signalCode !== null) return
    child.stdin?.end()
    const kill = setTimeout(() => killTree(child), exitMs)
    // Quitting and signing out wait on this, so a kill that does not end the
    // process is not waited on for good either.
    let giveUp: NodeJS.Timeout | undefined
    await Promise.race([
      exited(child),
      new Promise<void>((resolve) => {
        giveUp = setTimeout(resolve, exitMs * 2)
      }),
    ])
    clearTimeout(kill)
    clearTimeout(giveUp)
  }

  return {
    shellPaths,

    async start(config: ShellConfig) {
      if (provider || restart) return
      serving = config
      await run(config)
    },

    /**
     * Quitting stops the provider and keeps the sync root, so the folder
     * stays in File Explorer with the files it holds, and a file not on the
     * PC fails to open until the app runs again. Signing out removes what
     * the library holds in the folder, since that is the account's file
     * names and the contents of everything it downloaded. A file a program
     * has open does not hold sign-out. The removal the app runs at each
     * launch with no account, or a later start of the provider, deletes it
     * once Windows lets it, as `teardown.ts` beside the provider says.
     */
    async stop(opts?: StopOptions) {
      await stopProvider()
      const target = serving ?? opts?.config ?? null
      const left = opts?.remove && target ? await removeFolder(target, removeMs) : 'done'
      // Left as an error on failure, so the caller sees the folder is still
      // there and holds the wipe.
      if (left === 'failed') {
        state = 'error'
        return
      }
      state = 'absent'
      serving = null
    },

    // Before a forced reset rebuilds the library. The folder is kept, since
    // its next rebuild sees the library was replaced and keeps every file
    // whose bytes have not uploaded, as `folder.ts` beside the provider says.
    discard: async () => false,
    status: () => state,
    mountPath: () => (serving && state === 'mounted' ? folderFor(serving) : null),
    // Whatever the provider's state. The app records the mount once after
    // `start` and again only when the daemon reconnects, so a provider that
    // restarts or says it is ready late would otherwise leave the daemon
    // reaching none of the folder's copies until then.
    mount: () => (serving ? { id: serving.domainId } : null),
  }
}
