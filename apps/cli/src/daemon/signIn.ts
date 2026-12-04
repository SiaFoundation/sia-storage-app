/*
 * Signs the daemon in to the indexer, and keeps trying while it cannot be
 * reached.
 *
 * The desktop app opens at login and starts the daemon, often before the Mac
 * has a network. The SDK's connect throws when the indexer cannot be reached,
 * at once with no network or no DNS, and after its request timeout when
 * packets go unanswered. Trying once at boot leaves the daemon signed out
 * until it restarts, with the app showing "Connecting to indexer" the whole
 * time.
 *
 * Only a thrown attempt is retried. One that returns false reached a
 * decision: there is no account on this device, or the indexer refused the
 * key, and neither changes by asking again. Signing in later sends the
 * daemon's `connect` request, which makes a fresh attempt.
 */
import { logger } from '@siastorage/logger'
import { readState, writeState } from '@siastorage/node-adapters'
import { type CliApp, connectSdk } from '../app'

/**
 * Waits between attempts, the last repeating. Short at first, because the
 * usual cause is a network that comes up seconds after login.
 */
export const SIGN_IN_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000]

/**
 * How an attempt ended. `retrying` is an attempt that threw, with the next one
 * scheduled. `not-connected` reached a decision, or was stopped by shutdown.
 */
export type SignInOutcome = 'connected' | 'retrying' | 'not-connected'

/**
 * How long `settled` holds after the first attempt starts. The SDK's connect
 * against an indexer that accepts the connection and never answers can run
 * longer than any command should wait, and each `sia` command is a new
 * process, so only a limit kept here bounds the wait across all of them.
 */
export const FIRST_ATTEMPT_WAIT_MS = 15_000

export type SignIn = {
  /**
   * Makes one attempt and resolves with how it ended. A call while an attempt
   * runs waits for that one, because the SDK's auth
   * adapter holds one builder and a second connect would replace it under
   * the first. An attempt that throws schedules the next, whoever made it.
   *
   * `firstSync` is for a sign-in made after boot. It raises the first-sync
   * gate when an attempt connects, including a retry after this one threw:
   * an account with nothing in it never sets `isSyncingDown`, so without the
   * gate a client cannot tell the first sync having finished from it not
   * having run. `syncDownEventsBatch` dismisses the gate when it catches up.
   */
  attempt(opts?: { firstSync?: boolean }): Promise<SignInOutcome>
  /** Attempts now, unless one is running, waiting or has connected. */
  start(): void
  /**
   * Resolves once the first attempt has ended, `stop` has been called, or
   * `FIRST_ATTEMPT_WAIT_MS` has passed since that attempt started, and at once
   * after any of these or before any attempt. The daemon serves IPC before its
   * first attempt finishes, and a CLI command waits on this so it does not
   * reach a daemon with no SDK. Retries and later sign-ins are not waited on,
   * because an attempt against a network that drops packets runs until the
   * SDK's request timeout and every command would wait behind it. It makes no
   * attempt of its own.
   */
  settled(): Promise<void>
  /**
   * Ends the retries. An attempt still waiting on the indexer returns
   * without attaching the SDK or starting the uploader.
   */
  stop(): void
}

export function createSignIn(
  app: CliApp,
  opts: {
    delaysMs?: number[]
    connect?: (app: CliApp, signal: AbortSignal) => Promise<boolean>
    firstAttemptWaitMs?: number
  } = {},
): SignIn {
  const delays = opts.delaysMs ?? SIGN_IN_RETRY_DELAYS_MS
  const connect = opts.connect ?? connectSdk
  let running: Promise<SignInOutcome> | null = null
  // Set while `settled` holds for the first attempt, and never set again.
  // `releaseWaiters` ends that hold, from the attempt, its limit or `stop`.
  let firstAttempt: Promise<void> | null = null
  let releaseWaiters: (() => void) | null = null
  let attempted = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopping = new AbortController()
  let failures = 0
  let firstSyncWanted = false

  const isConnected = () => app.service.connection.getState().isConnected

  function retryLater(): void {
    if (stopping.signal.aborted || timer) return
    const inMs = delays[Math.min(failures, delays.length - 1)]
    failures += 1
    logger.info('daemon', 'sign_in_retry', { inMs, failures })
    timer = setTimeout(() => {
      timer = null
      if (!stopping.signal.aborted && !isConnected()) void once()
    }, inMs)
  }

  function once(): Promise<SignInOutcome> {
    // An attempt made while a retry waits takes its place. Left set, the
    // timer would make another attempt after this one reached a decision,
    // and a connect request would have been told nothing is retrying.
    if (timer) clearTimeout(timer)
    timer = null
    running ??= connect(app, stopping.signal)
      .then(
        (connected) => {
          if (connected) {
            logger.info('daemon', 'signed_in', { retries: failures })
            failures = 0
            if (firstSyncWanted) app.service.sync.setState({ syncGateStatus: 'pending' })
            // Boot wrote the state file before this attempt finished, and
            // `sia status` falls back to it when the daemon does not answer.
            // A write that fails, as on a full disk, must not turn the sign-in
            // into a rejection, because nothing handles a rejection from a
            // retry its timer started, and an unhandled one ends the daemon.
            const state = readState(app.paths.statePath)
            if (state && !state.connected) {
              try {
                writeState(app.paths.statePath, { ...state, connected: true })
              } catch (e) {
                logger.warn('daemon', 'state_write_failed', { error: e as Error })
              }
            }
          }
          // Connected, or decided against: either way the request is settled.
          firstSyncWanted = false
          return connected ? ('connected' as const) : ('not-connected' as const)
        },
        (e) => {
          logger.warn('daemon', 'sdk_connect_failed', { error: e as Error, failures })
          retryLater()
          return stopping.signal.aborted ? ('not-connected' as const) : ('retrying' as const)
        },
      )
      .finally(() => {
        running = null
      })
    if (!attempted) {
      attempted = true
      const attempt = running
      let limit: ReturnType<typeof setTimeout> | undefined
      firstAttempt = new Promise<void>((release) => {
        releaseWaiters = release
        // Unref'd, so the limit never keeps a process alive by itself.
        limit = setTimeout(release, opts.firstAttemptWaitMs ?? FIRST_ATTEMPT_WAIT_MS)
        limit.unref?.()
        // On rejection too, so no waiter is held by an attempt that threw past
        // its own handlers.
        attempt.then(
          () => release(),
          () => release(),
        )
      }).then(() => {
        clearTimeout(limit)
        firstAttempt = null
        releaseWaiters = null
      })
    }
    return running
  }

  return {
    attempt(attemptOpts) {
      if (attemptOpts?.firstSync) firstSyncWanted = true
      return once()
    },
    start() {
      if (stopping.signal.aborted) stopping = new AbortController()
      if (!timer && !running && !isConnected()) void once()
    },
    settled() {
      return firstAttempt ?? Promise.resolve()
    },
    stop() {
      // A stopping daemon attaches no SDK, so nothing is gained by holding.
      releaseWaiters?.()
      stopping.abort()
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}
