import { addAppender, createConsoleAppender, logger } from '@siastorage/logger'
import packageJson from '../../package.json'
import { ensureDataDir, getDataDir, getPaths, writeState } from '@siastorage/node-adapters'
import { createCliAppService } from '../app'
import { applyForcedReset } from './forcedReset'
import { buildIpcSurface, startIpcDispatcher } from './ipc'
import { startProviderListener } from './ipc/provider'
import { daemonStarter } from './ipc/status'
import {
  acquireLockOrExit,
  attachSignalHandlers,
  executeShutdown,
  type ShutdownContext,
} from './lifecycle'
import { initializeScheduler } from './scheduler'
import { createSignIn } from './signIn'
import { cliVariant } from '../lib/variant'
import { daemonBuild } from '../lib/version'

/**
 * Build identifier a storage-provider shell must match to call anything.
 *
 * Read from the package because the packaging script stamps the same value into
 * the extension's Info.plist; two hand-maintained constants would only disagree
 * at run time.
 */
const DAEMON_VERSION = packageJson.version

export type DaemonContext = ShutdownContext & {
  shutdown: () => Promise<void>
}

/**
 * Boots the daemon end-to-end: app service, single-instance lock, scheduled
 * background services, IPC servers, signal handlers, then the indexer
 * sign-in.
 *
 * The sockets come before the sign-in. Reaching the indexer takes as long as
 * the network does, which is the SDK's request timeout when packets go
 * unanswered, and the Finder extension takes the folder offline once nothing
 * has listened on its socket for five seconds. A daemon that signed in first
 * could restart into an offline folder.
 *
 * Booted by `sia daemon start`, detached by default or in the terminal with
 * `--foreground`.
 */
export async function startServices(dataDir?: string): Promise<DaemonContext> {
  // Spawned detached, stdout is the daemon.log file, and escape codes would
  // garble it, so colour only when stdout is a real terminal (`--foreground`).
  addAppender(createConsoleAppender({ ansi: process.stdout.isTTY === true }))

  // Env rather than flags: `spawnDaemon` re-spawns this with no argv, so the
  // environment is the only channel that survives. Absent means no shell.
  const providerSocket = process.env.SIA_PROVIDER_SOCKET
  const handoffDir = process.env.SIA_HANDOFF_DIR

  // The lock comes first: a forced reset deletes the library, and only the one
  // daemon allowed to run may do that.
  const dir = dataDir ?? getDataDir(cliVariant())
  ensureDataDir(dir)
  const lock = acquireLockOrExit(getPaths(dir))
  await applyForcedReset(getPaths(dir), cliVariant())
  const app = await createCliAppService(dir, { handoffDir })
  const signIn = createSignIn(app)

  const { scheduler } = initializeScheduler(app)

  // Connected is false until the sign-in below succeeds, which rewrites it.
  writeState(app.paths.statePath, {
    pid: process.pid,
    startedAt: Date.now(),
    connected: false,
  })

  // Declared before either is built because the IPC server's `shutdown` calls
  // the function that references it. Signal handlers attach after it is set.
  let ctx: ShutdownContext | null = null
  const shutdown = async () => {
    if (!ctx) return
    return executeShutdown(ctx)
  }
  // Cache mutations reach this socket only. A storage-provider shell holds no
  // caches, so the provider socket carries the change signal alone.
  const surface = buildIpcSurface(
    app,
    () => {
      void shutdown()
    },
    signIn,
  )
  const ipcServer = startIpcDispatcher(app, app.paths.sockPath, surface)
  const providerServer = providerSocket
    ? startProviderListener(
        app,
        surface.handlers,
        {
          socketPath: providerSocket,
          version: DAEMON_VERSION,
          libraryPath: app.paths.dataDir,
        },
        surface.materializing,
        surface.shareRequests,
      )
    : undefined
  ctx = { app, scheduler, ipcServer, providerServer, lock, signIn }

  attachSignalHandlers(shutdown)
  // No await between `startIpcDispatcher` above and this call. `settled`
  // returns at once before the first attempt starts, so a request served in
  // between would skip the wait for it.
  signIn.start()

  return { ...ctx, shutdown }
}

export async function startDaemon(dataDir?: string): Promise<void> {
  await startServices(dataDir)
  logger.info('daemon', 'started', {
    pid: process.pid,
    build: daemonBuild() ?? 'unstamped',
    startedBy: daemonStarter(),
  })
  console.log(`Daemon started (PID: ${process.pid})`)
}
