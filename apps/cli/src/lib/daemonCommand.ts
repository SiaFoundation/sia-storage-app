/**
 * Helpers that commands talking to the daemon share, for starting it, for
 * giving up, and for asking it whether it is connected.
 */
import { type DaemonState, getPaths, sendIpcCommand } from '@siastorage/node-adapters'
import { type EnsureDaemonOptions, ensureDaemonRunning } from '../daemon/supervisor'

/**
 * Starts the daemon if needed and returns its socket path. The caller makes
 * the client: it forwards every property to the daemon, `then` included, so
 * a promise resolving to the client would send the daemon a `then` call.
 */
export async function ensureDaemon(
  dataDir: string,
  opts: EnsureDaemonOptions = {},
): Promise<string> {
  const p = getPaths(dataDir)
  await ensureDaemonRunning(p, opts)
  return p.sockPath
}

/** Prints `message` to stderr and exits with status 1. */
export function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

/**
 * Whether the daemon is signed in, as it answers itself. The state file it
 * rewrites on sign-in can lag, as when that write failed on a full disk, so
 * the file is only the fallback for a daemon that does not answer, and only
 * when it is that daemon's. A daemon that crashed leaves its file behind, and
 * the one replacing it writes the pid file before it rewrites the state file.
 */
export async function daemonConnected(
  sockPath: string,
  state: DaemonState | null,
  pid: number | null,
): Promise<boolean> {
  try {
    const live = (await sendIpcCommand(sockPath, 'status', {}, 2_000)) as { connected: boolean }
    return live.connected
  } catch {
    return state !== null && state.pid === pid && state.connected
  }
}
