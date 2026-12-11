import { describe, expect, it, jest, mock, setSystemTime } from 'bun:test'
import type { AppService } from '@siastorage/core/app'

let daemonUp = true
let connectAnswer = { connected: true, retrying: false }
mock.module('./api', () => ({
  sia: {
    daemonReachable: async () => daemonUp,
    openUrl: async () => {},
    connectDaemon: async () => connectAnswer,
  },
}))

const {
  APPROVAL_TIMED_OUT,
  APPROVAL_WAIT_MS,
  checkPhrase,
  CONNECT_FAILED,
  DAEMON_DOWN,
  NOT_APPROVED,
  REGISTER_FAILED,
  register,
  requestApproval,
  safeMessage,
} = await import('./pairing')

type Builder = Partial<AppService['auth']['builder']>

/** An app whose pairing calls all succeed, with `builder` laid over the SDK's part. */
function fakeApp(builder: Builder): AppService {
  return {
    settings: {
      getIndexerURL: async () => 'https://indexer.test',
      setIndexerURL: async () => {},
      setHasOnboarded: async () => {},
    },
    auth: {
      validateRecoveryPhrase: async () => {},
      validateMnemonic: async () => 'valid',
      setMnemonicHash: async () => {},
      onConnected: async () => {},
      builder: {
        create: async () => {},
        requestConnection: async () => 'https://indexer.test/approve',
        waitForApproval: async () => {},
        // A promise, as the remote facade returns, though the facade's type says void.
        cancel: async () => {},
        register: async () => 'key',
        ...builder,
      },
    },
  } as unknown as AppService
}

describe('pairing', () => {
  it('an account is reconnecting unless the SDK says it is new', async () => {
    const answer = (reconnecting: boolean | null) =>
      requestApproval(fakeApp({ reconnecting: async () => reconnecting }), () => {})

    expect(await answer(true)).toEqual({ reconnecting: true })
    expect(await answer(false)).toEqual({ reconnecting: false })
    expect(await answer(null)).toEqual({ reconnecting: true })
  })

  it('hands over the approval link before waiting for the approval', async () => {
    const events: string[] = []
    const app = fakeApp({
      waitForApproval: async () => {
        events.push('wait')
      },
      reconnecting: async () => false,
    })

    await requestApproval(
      app,
      () => {},
      (url) => events.push(url),
    )

    expect(events).toEqual(['https://indexer.test/approve', 'wait'])
  })

  it('the failure message names what ended the wait, the five-minute timer or a denial, whatever the wall clock says', async () => {
    // No answer at all: only the renderer's timer can end the wait.
    let cancels = 0
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => (entered = resolve))
    const silent = fakeApp({
      waitForApproval: () => {
        entered()
        return new Promise<void>(() => {})
      },
      cancel: (async () => {
        cancels++
      }) as unknown as () => void,
    })
    jest.useFakeTimers()
    try {
      const timedOut = requestApproval(silent, () => {})
      await waiting
      jest.advanceTimersByTime(APPROVAL_WAIT_MS)
      await expect(timedOut).rejects.toThrow(APPROVAL_TIMED_OUT)
      expect(cancels).toBe(1)
    } finally {
      jest.useRealTimers()
    }

    // A denial after the wall clock has passed five minutes, as when the
    // computer slept through the wait and timers paused with it.
    const deniedAfterSleep = fakeApp({
      waitForApproval: async () => {
        setSystemTime(new Date(Date.now() + APPROVAL_WAIT_MS + 60_000))
        throw new Error('Connection request denied')
      },
    })
    try {
      await expect(requestApproval(deniedAfterSleep, () => {})).rejects.toThrow(NOT_APPROVED)
    } finally {
      setSystemTime()
    }
  })

  it('both approval failure messages reach the form as written', () => {
    expect(safeMessage(new Error(APPROVAL_TIMED_OUT))).toBe(APPROVAL_TIMED_OUT)
    expect(safeMessage(new Error(NOT_APPROVED))).toBe(NOT_APPROVED)
  })

  it("a phrase the SDK cannot check against a reconnecting account's keys is unverified", async () => {
    const app = fakeApp({ matchesExistingAppKey: async () => null })

    expect(await checkPhrase(app, 'phrase', { mustMatch: true })).toBe('unverified')
    expect(await checkPhrase(app, 'phrase', { mustMatch: false })).toBe('ok')
  })

  it('a registration that fails says to start over, or that the daemon is down', async () => {
    const app = fakeApp({
      register: async () => {
        throw new Error('no approved request at /tmp/sia.sock')
      },
    })

    daemonUp = true
    await expect(register(app, 'phrase', () => {})).rejects.toThrow(REGISTER_FAILED)
    daemonUp = false
    await expect(register(app, 'phrase', () => {})).rejects.toThrow(DAEMON_DOWN)
    daemonUp = true
  })

  it('finishes signing in while the daemon keeps trying to reach the indexer, and fails on a refusal', async () => {
    const steps: string[] = []

    connectAnswer = { connected: false, retrying: true }
    await register(fakeApp({}), 'phrase', (step) => steps.push(step))
    expect(steps.at(-1)).toBe('done')

    connectAnswer = { connected: false, retrying: false }
    await expect(register(fakeApp({}), 'phrase', () => {})).rejects.toThrow(CONNECT_FAILED)
    connectAnswer = { connected: true, retrying: false }
  })
})
