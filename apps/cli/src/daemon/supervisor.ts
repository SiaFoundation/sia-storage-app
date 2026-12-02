import { IpcTimeoutError } from '@siastorage/core/lib/ipcEndpoint'
import {
  isDaemonRunning,
  readDaemonPid,
  sendIpcCommand,
  type getPaths,
} from '@siastorage/node-adapters'
import { spawnDaemon } from './spawn'

export type EnsureDaemonOptions = {
  /**
   * False for a command that only reads or changes the library, which works
   * without the SDK and should not wait on a sign-in attempt.
   */
  waitForSignIn?: boolean
}

export async function ensureDaemonRunning(
  paths: ReturnType<typeof getPaths>,
  opts: EnsureDaemonOptions = {},
): Promise<void> {
  if (!isDaemonRunning(paths.pidPath)) {
    spawnDaemon(paths)
  }

  // Always wait for the IPC server to respond — the PID file can exist before
  // the daemon has bound its socket, and a "running" check that skips this
  // ping causes the very next IPC call to fail spuriously.
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      await sendIpcCommand(paths.sockPath, 'ping', {}, 2000)
      if (opts.waitForSignIn !== false) await signInSettled(paths)
      return
    } catch {
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  console.error('Failed to start daemon within 15 seconds. Check "sia logs" for details.')
  process.exit(1)
}

// How long a command waits for the daemon's first sign-in attempt. Its own
// budget rather than what the ping left of the start deadline, so the wait does
// not depend on how long the daemon took to answer.
const SIGN_IN_WAIT_MS = 15_000

// The daemon this process has already waited on, keyed by pid so a daemon that
// replaced it is waited on again. `sia download` calls `ensureDaemonRunning`
// twice, and a first attempt the network leaves hanging would otherwise cost
// each call the full wait. `undefined` until a wait, since a daemon whose pid
// file is missing reads as `null` every time and is still one daemon.
let waitedForPid: number | null | undefined

/**
 * The daemon answers `ping` before its first sign-in attempt has finished, so
 * a command that reaches it meanwhile finds no SDK, and `sia download` fails
 * with "SDK not initialized". That happens to a command run alongside the one
 * that started the daemon as much as to that one, so every command that needs
 * the SDK waits. The daemon answers at once after that attempt has ended,
 * whatever came of it, so a retry against an unreachable indexer holds no
 * command up. An error, as from a daemon too old to have the request or one
 * that exits, or the wait running out lets the command go ahead, as it would
 * against a daemon that is not signed in.
 */
async function signInSettled(paths: ReturnType<typeof getPaths>): Promise<void> {
  const pid = readDaemonPid(paths.pidPath)
  if (pid === waitedForPid) return
  try {
    await sendIpcCommand(paths.sockPath, 'signInSettled', {}, SIGN_IN_WAIT_MS)
    waitedForPid = pid
  } catch (e) {
    // A timeout has spent the whole wait, and asking again would spend it
    // again. Any other failure returns at once, so a later call asks again.
    if (e instanceof IpcTimeoutError) waitedForPid = pid
  }
}

export async function daemonCommand(
  paths: ReturnType<typeof getPaths>,
  method: string,
  params: Record<string, unknown> = {},
  opts: EnsureDaemonOptions = {},
): Promise<unknown> {
  await ensureDaemonRunning(paths, opts)
  return sendIpcCommand(paths.sockPath, method, params)
}
