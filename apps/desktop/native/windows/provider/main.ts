/*
 * The Windows integration: the process behind the library's folder in File
 * Explorer. The desktop app starts it under Bun, the runtime the daemon runs
 * under, for as long as the app runs.
 *
 * `serve` registers the folder as a sync root and connects to it, then joins
 * three things to the folder's logic (`folder.ts`): the daemon, over its
 * provider socket and the mount link held open on it, the callbacks Windows
 * makes (`cloudFiles.ts`), and a watch on the folder for what Windows has no
 * callback for. It also opens the agreed-state file (`agreedState.ts`),
 * which the folder's logic keeps between runs, and the volume's change
 * journal (`journal.ts`). It prints `ready` once the folder is served, and
 * ends when its standard input closes, which is how the app stops it and
 * what happens when the app dies. `remove` takes the folder down at
 * sign-out, as `teardown.ts` says, prints `removing` as it goes, and exits 2
 * while that is not finished. `check` compiles `shim.c` and exits, which is
 * how the build finds out that the runtime it ships can compile it on the
 * build machine.
 *
 * usage: bun main.ts serve <folder> <mount id> <display name> <icon>
 *        bun main.ts remove <folder> <mount id>
 *        bun main.ts check
 *
 * `serve` reads the daemon's provider socket and the handoff directory from
 * SIA_PROVIDER_SOCKET and SIA_HANDOFF_DIR, as the daemon does. Both modes log
 * to provider.log in the daemon's data directory, `~/.sia` unless
 * SIA_DATA_DIR says otherwise.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, watch, writeSync } from 'node:fs'
import { join } from 'node:path'
import { type ProviderChanges, WORKING_SET_ID } from '@siastorage/core/types'
import { addAppender, formatPlainLog, logger } from '@siastorage/logger'
import { sendIpcCommand } from '@siastorage/node-adapters/ipc'
import { type HeldMountLink, holdMountLink } from '@siastorage/node-adapters/mountLink'
import { getDataDir } from '@siastorage/node-adapters/paths'
import { compileShim, connectCloudFiles, takeWaiting } from './cloudFiles'
import { createFolder, prune } from './folder'
import { currentPosition, openJournal } from './journal'
import { openAgreedState } from './agreedState'
import { registerSyncRoot, syncRootRegistered, unregisterSyncRoot } from './syncRoot'
import { type SyncRoot, teardown } from './teardown'

/** How often the callbacks Windows queued are taken. A read waits on this. */
const POLL_MS = 10
/**
 * How long a path has to go unchanged before it is examined. A program
 * saving a file changes it several times in a row.
 */
const QUIET_MS = 500
const CHANGES_POLL_MS = 1000
/**
 * The longest wait between passes that fail in a row, as while the daemon
 * refuses what was done in the folder while the app was closed, each try
 * of which lists the library and walks the folder.
 */
const RETRY_MAX_MS = 60_000
/**
 * How often the change journal's position is saved while the folder is
 * quiet. A change made in the folder since the last save is read back from
 * the journal at the next start, so it keeps its time when the app is killed.
 */
const CHECKPOINT_MS = 30_000
/** A save sends the whole file, which the daemon hashes before it answers. */
const CALL_TIMEOUT_MS = 5 * 60_000
/** A range not served within the system's 60 second fetch timeout is of no use. */
const FETCH_TIMEOUT_MS = 60_000
/** How many items `prune` looks at between the lines `remove` prints to say it is still going. */
const PROGRESS_EVERY = 100

const failed = (event: string) => (e: unknown) =>
  logger.error('provider', event, { error: e as Error })

async function serve(root: string, mountId: string, name: string, icon: string): Promise<never> {
  const { SIA_PROVIDER_SOCKET: socket, SIA_HANDOFF_DIR: handoffDir } = process.env
  if (!socket || !handoffDir) {
    throw new Error('SIA_PROVIDER_SOCKET and SIA_HANDOFF_DIR must be set')
  }
  // A teardown begun at sign-out is finished first, and its folder never
  // served. Exiting without `taken` has the app start the provider again
  // later.
  if (teardown(root, syncRoot(root, mountId), false) === 'pending') process.exit(1)
  // A folder by this name with files in it that is not the app's sync root
  // is the user's own, and is left as it is. The app reads `taken` as a
  // reason not to start the provider again.
  if (existsSync(root) && readdirSync(root).length > 0 && !syncRootRegistered(mountId)) {
    logger.error('provider', 'folder_taken', { root })
    process.stdout.write('taken\n')
    process.exit(1)
  }
  const agreed = openAgreedState(join(getDataDir(), 'provider', `${mountId}.db`))
  mkdirSync(root, { recursive: true })
  mkdirSync(handoffDir, { recursive: true })
  registerSyncRoot(root, mountId, name, icon)
  const cloud = connectCloudFiles(root)
  const daemon = <T>(method: string, ...args: unknown[]) =>
    sendIpcCommand(
      socket,
      `ds:provider:${method}`,
      { args },
      method === 'fetchRange' ? FETCH_TIMEOUT_MS : CALL_TIMEOUT_MS,
    ) as Promise<T>
  const journal = openJournal(root) ?? undefined
  const folder = createFolder({ root, handoffDir, cloud, daemon, agreed, journal })

  // Windows gives a process no signal it can catch, and a provider left
  // connected to the sync root keeps the app's next one from connecting.
  process.stdin.on('close', () => {
    cloud.disconnect()
    journal?.close()
    agreed.close()
    process.exit(0)
  })
  process.stdin.resume()

  /** Paths that changed, by when each is due to be examined. */
  const due = new Map<string, number>()
  const watcher = watch(root, { recursive: true }, (_event, rel) => {
    // No name means Windows had more changes than it could hold, and
    // dropped them.
    if (rel === null) folder.scan().catch(failed('scan_failed'))
    else due.set(rel, Date.now() + QUIET_MS)
  })
  // With no watch, changes made in the folder go unseen. The app starts a
  // provider that exits again.
  watcher.on('error', (e) => {
    failed('watch_failed')(e)
    process.exit(1)
  })
  let checkpointAt = Date.now() + CHECKPOINT_MS
  setInterval(() => {
    // Read before the callbacks waiting are taken. The folder saves the one
    // read at the checkpoint before, as `checkpoint` says.
    const position = Date.now() >= checkpointAt && journal ? currentPosition(journal) : null
    // Callbacks before paths: a rename's callback moves the entry, and the
    // old path examined first would read as the file having left the folder.
    const events = takeWaiting(cloud)
    for (const event of events) folder.handle(event).catch(failed('callback_failed'))
    const now = Date.now()
    for (const [rel, at] of due) {
      if (at > now) continue
      due.delete(rel)
      folder.examine(rel).catch((e) => {
        // A program still writing the file holds it, and its close is
        // another change to the path.
        if ((e as NodeJS.ErrnoException).code !== 'EBUSY') failed('examine_failed')(e)
      })
    }
    // With a callback taken or a path waiting to be examined, a change made
    // before the position may not be sent yet, so the next poll tries again.
    if (position && events.length === 0 && due.size === 0) {
      checkpointAt = Date.now() + CHECKPOINT_MS
      folder.checkpoint(position).catch(failed('checkpoint_failed'))
    }
  }, POLL_MS)
  setInterval(() => folder.touchOpened().catch(failed('touch_failed')), CHANGES_POLL_MS)

  process.stdout.write('ready\n')
  logger.info('provider', 'serving', { root, mountId })

  // One pass per connection to the daemon, which restarts under the app. The
  // rebuild that starts a pass sends what was done in the folder whose call
  // failed while the daemon was away, and what was done while the app was
  // closed.
  let link: HeldMountLink | undefined
  let failing = false
  let retryMs = CHANGES_POLL_MS
  for (;;) {
    try {
      link = await holdMountLink(socket, folder.answer)
      // The app can have a killed daemon running again before the next poll
      // below, so no call fails, and only the old link ending says the new
      // daemon has none.
      let linked = true
      void link.closed.then(() => {
        linked = false
        folder.detach()
      })
      // The app's setup view shows the folders as being prepared until this rebuild ends.
      await sendIpcCommand(socket, 'warm', { args: ['start'] })
      let anchor = await folder.refresh()
      await sendIpcCommand(socket, 'warm', { args: ['settled'] })
      // The daemon asks for the files the folder holds when the link
      // attaches, which can be before this rebuild ends. Asking again reads
      // what the rebuild left.
      await daemon('mountChanged')
      failing = false
      retryMs = CHANGES_POLL_MS
      while (linked) {
        const from = anchor
        const page = await folder.changes(() =>
          daemon<ProviderChanges>('changes', WORKING_SET_ID, from),
        )
        if (page.expired) {
          anchor = await folder.refresh()
          // As after the first rebuild above.
          await daemon('mountChanged')
          continue
        }
        anchor = page.anchor
        if (!page.hasMore) await Bun.sleep(CHANGES_POLL_MS)
      }
    } catch (e) {
      // Logged when a pass first fails, not on each try after it, until one
      // gets through its rebuild.
      if (!failing) failed('pass_failed')(e)
      failing = true
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS)
    }
    link?.close()
    await Bun.sleep(retryMs)
  }
}

/** `report` is called before each call on the sync root and every `PROGRESS_EVERY` items `prune` looks at. */
function syncRoot(root: string, mountId: string, report: () => void = () => {}): SyncRoot {
  return {
    registered: () => {
      report()
      return syncRootRegistered(mountId)
    },
    prune: (busy) => {
      report()
      const cloud = connectCloudFiles(root)
      let seen = 0
      try {
        prune(cloud, root, root, null, busy, () => {
          if (++seen % PROGRESS_EVERY === 0) report()
        })
      } finally {
        cloud.disconnect()
      }
    },
    unregister: () => {
      report()
      unregisterSyncRoot(mountId)
    },
  }
}

/**
 * Takes the folder down, as `teardown.ts` says. The app ends a removal that
 * goes quiet, so it prints a line as it goes, with `writeSync` since `prune`
 * and the PowerShell calls hold the event loop. A write to a pipe the app has
 * closed, as when it is ended during sign-out, throws, and is ignored so the
 * removal still finishes.
 */
function remove(root: string, mountId: string): void {
  const report = () => {
    try {
      writeSync(1, 'removing\n')
    } catch {}
  }
  if (teardown(root, syncRoot(root, mountId, report)) === 'pending') process.exitCode = 2
}

const [mode, root, mountId, name, icon] = process.argv.slice(2)
const logFile = join(getDataDir(), 'provider.log')
addAppender({ write: (entry) => appendFileSync(logFile, `${formatPlainLog(entry)}\n`) })
if (mode === 'serve') await serve(root, mountId, name, icon)
else if (mode === 'remove') remove(root, mountId)
else if (mode === 'check') compileShim()
else {
  throw new Error(
    'usage: bun main.ts serve|remove <folder> <mount id> [<display name> <icon>], or bun main.ts check',
  )
}
