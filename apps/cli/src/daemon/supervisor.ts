import { isDaemonRunning, sendIpcCommand, type getPaths } from '@siastorage/node-adapters'
import { spawnDaemon } from './spawn'

export async function ensureDaemonRunning(paths: ReturnType<typeof getPaths>): Promise<void> {
  const spawned = !isDaemonRunning(paths.pidPath)
  if (spawned) {
    spawnDaemon(paths)
  }

  // Always wait for the IPC server to respond — the PID file can exist before
  // the daemon has bound its socket, and a "running" check that skips this
  // ping causes the very next IPC call to fail spuriously.
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      await sendIpcCommand(paths.sockPath, 'ping', {}, 2000)
      if (spawned) await signInSettled(paths, deadline)
      return
    } catch {
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  console.error('Failed to start daemon within 15 seconds. Check "sia logs" for details.')
  process.exit(1)
}

/**
 * The daemon answers `ping` before it has signed in, so the command that
 * spawned it would otherwise reach a daemon with no SDK, and `sia download`
 * fails with "SDK not initialized". A daemon that was already running is not
 * waited on: one that is offline keeps retrying, and a command that reads only
 * the library should not wait on that. An error or the deadline lets the
 * command go ahead, as it would against a daemon that is not signed in.
 */
async function signInSettled(paths: ReturnType<typeof getPaths>, deadline: number): Promise<void> {
  try {
    await sendIpcCommand(paths.sockPath, 'signInSettled', {}, Math.max(deadline - Date.now(), 1000))
  } catch {}
}

export async function daemonCommand(
  paths: ReturnType<typeof getPaths>,
  method: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  await ensureDaemonRunning(paths)
  return sendIpcCommand(paths.sockPath, method, params)
}
