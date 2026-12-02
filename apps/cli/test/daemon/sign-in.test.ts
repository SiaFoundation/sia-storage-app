import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Sdk } from '@siafoundation/sia-storage'
import * as nodeAdapters from '@siastorage/node-adapters'
import type { CliApp } from '../../src/app'
import { createSignIn } from '../../src/daemon/signIn'
import { createTestApp } from '../helpers'

describe('the daemon signing in to the indexer', () => {
  let tempDir: string
  let app: CliApp
  let calls: number

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sia-cli-sign-in-'))
    app = await createTestApp(tempDir)
    calls = 0
  })

  afterEach(async () => {
    // A connect through the real bootstrap starts the uploader, whose loop
    // would otherwise keep the test process alive.
    await app.service.uploader.shutdown()
    app.internal.events.dispose()
    app.db.close?.()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  /** A connect that throws until `up()` is called, as the SDK does with no network. */
  function network() {
    let reachable = false
    const connect = async (cli: CliApp) => {
      calls += 1
      if (!reachable) throw new Error('error sending request: connection refused')
      cli.service.connection.setState({ isConnected: true, connectionError: null })
      return true
    }
    return { connect, up: () => (reachable = true) }
  }

  async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('timed out')
      await new Promise((r) => setTimeout(r, 5))
    }
  }

  it('keeps trying while the indexer cannot be reached, and stops once signed in', async () => {
    const net = network()
    const signIn = createSignIn(app, { connect: net.connect, delaysMs: [10, 20] })

    signIn.start()
    await until(() => calls >= 3)
    expect(app.service.connection.getState().isConnected).toBe(false)

    net.up()
    await until(() => app.service.connection.getState().isConnected)
    const settled = calls
    await new Promise((r) => setTimeout(r, 60))
    expect(calls).toBe(settled)
    signIn.stop()
  })

  it('does not retry an attempt that found no account', async () => {
    const signIn = createSignIn(app, {
      connect: async () => {
        calls += 1
        return false
      },
      delaysMs: [10],
    })

    signIn.start()
    await new Promise((r) => setTimeout(r, 60))

    expect(calls).toBe(1)
    expect(await signIn.attempt()).toBe('not-connected')
    signIn.stop()
  })

  it('makes one attempt for two callers asking at once', async () => {
    let release!: () => void
    const signIn = createSignIn(app, {
      connect: async (cli) => {
        calls += 1
        await new Promise<void>((r) => (release = r))
        cli.service.connection.setState({ isConnected: true, connectionError: null })
        return true
      },
    })

    const first = signIn.attempt()
    const second = signIn.attempt()
    release()

    expect(await Promise.all([first, second])).toEqual(['connected', 'connected'])
    expect(calls).toBe(1)
  })

  it('settles once the first attempt ends, and makes no attempt of its own', async () => {
    let release!: () => void
    const signIn = createSignIn(app, {
      connect: async (cli) => {
        calls += 1
        await new Promise<void>((r) => (release = r))
        cli.service.connection.setState({ isConnected: true, connectionError: null })
        return true
      },
    })

    signIn.start()
    let settled = false
    const waiting = signIn.settled().then(() => (settled = true))
    await new Promise((r) => setTimeout(r, 20))
    expect(settled).toBe(false)

    release()
    await waiting
    expect(app.service.connection.getState().isConnected).toBe(true)
    await signIn.settled()
    expect(calls).toBe(1)
  })

  /** Whether `promise` has resolved after the event loop has had a turn. */
  async function resolvedNow(promise: Promise<unknown>): Promise<boolean> {
    let resolved = false
    void promise.then(() => (resolved = true))
    await new Promise((r) => setTimeout(r, 20))
    return resolved
  }

  it('does not wait on a retry, which can run as long as the SDK request timeout', async () => {
    const signIn = createSignIn(app, {
      connect: async () => {
        calls += 1
        if (calls === 1) throw new Error('error sending request: connection refused')
        // A network that drops packets: the retry never returns.
        return new Promise<boolean>(() => {})
      },
      delaysMs: [10],
    })

    signIn.start()
    await until(() => calls === 2)
    expect(await resolvedNow(signIn.settled())).toBe(true)
    signIn.stop()
  })

  it('does not wait on a sign-in asked for after the first attempt found no account', async () => {
    let release!: () => void
    const signIn = createSignIn(app, {
      connect: async (cli) => {
        calls += 1
        if (calls === 1) return false
        await new Promise<void>((r) => (release = r))
        cli.service.connection.setState({ isConnected: true, connectionError: null })
        return true
      },
    })

    expect(await signIn.attempt()).toBe('not-connected')
    const later = signIn.attempt({ firstSync: true })
    await until(() => calls === 2)
    expect(await resolvedNow(signIn.settled())).toBe(true)
    release()
    expect(await later).toBe('connected')
  })

  it('stops waiting on a first attempt that runs past its limit, for every caller', async () => {
    const signIn = createSignIn(app, {
      connect: async () => {
        calls += 1
        // An indexer that accepts the connection and never answers.
        return new Promise<boolean>(() => {})
      },
      firstAttemptWaitMs: 50,
    })

    signIn.start()
    const waiting = signIn.settled()
    expect(await resolvedNow(waiting)).toBe(false)
    await new Promise((r) => setTimeout(r, 60))
    expect(await resolvedNow(waiting)).toBe(true)
    // A command that arrives later, while the attempt still runs, is not held.
    expect(await resolvedNow(signIn.settled())).toBe(true)
    signIn.stop()
  })

  it('counts the limit from when the first attempt started, not from when a caller asked', async () => {
    const signIn = createSignIn(app, {
      connect: async () => new Promise<boolean>(() => {}),
      firstAttemptWaitMs: 100,
    })

    signIn.start()
    await new Promise((r) => setTimeout(r, 70))
    const waiting = signIn.settled()
    // About 140ms after the attempt started and 70ms after the call, with the
    // check's own 20ms. Past a limit counted from the attempt, and short of one
    // counted from the call.
    await new Promise((r) => setTimeout(r, 50))
    expect(await resolvedNow(waiting)).toBe(true)
    signIn.stop()
  })

  it('stops waiting on the first attempt once the daemon stops', async () => {
    const signIn = createSignIn(app, {
      connect: async () => {
        calls += 1
        return new Promise<boolean>(() => {})
      },
    })

    signIn.start()
    const waiting = signIn.settled()
    expect(await resolvedNow(waiting)).toBe(false)
    signIn.stop()
    expect(await resolvedNow(waiting)).toBe(true)
    expect(await resolvedNow(signIn.settled())).toBe(true)
    // Starting again does not bring back the wait on the attempt still running.
    signIn.start()
    expect(await resolvedNow(signIn.settled())).toBe(true)
    signIn.stop()
  })

  it('counts a sign-in whose state file cannot be written, and stops the wait for it', async () => {
    fs.writeFileSync(
      app.paths.statePath,
      JSON.stringify({ pid: 1, startedAt: 0, connected: false }),
    )
    // As on a full disk: marking the state file connected throws.
    const writing = jest.spyOn(nodeAdapters, 'writeState').mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device')
    })
    let release!: () => void
    const signIn = createSignIn(app, {
      connect: async (cli) => {
        await new Promise<void>((r) => (release = r))
        cli.service.connection.setState({ isConnected: true, connectionError: null })
        return true
      },
    })

    const attempt = signIn.attempt()
    const waiting = signIn.settled()
    release()
    try {
      expect(await attempt).toBe('connected')
      expect(writing).toHaveBeenCalled()
      expect(await resolvedNow(waiting)).toBe(true)
      expect(await resolvedNow(signIn.settled())).toBe(true)
    } finally {
      writing.mockRestore()
    }
  })

  it('retries a sign-in that failed for want of a network, whoever asked for it', async () => {
    const net = network()
    const signIn = createSignIn(app, { connect: net.connect, delaysMs: [10] })

    expect(await signIn.attempt()).toBe('retrying')
    net.up()

    await until(() => app.service.connection.getState().isConnected)
    signIn.stop()
  })

  it('drops a waiting retry when a sign-in made in the meantime finds no account', async () => {
    const signIn = createSignIn(app, {
      connect: async () => {
        calls += 1
        if (calls === 1) throw new Error('error sending request: connection refused')
        return false
      },
      delaysMs: [60],
    })

    signIn.start()
    await until(() => calls === 1)
    // Past the first attempt's failure, so the retry is waiting.
    await new Promise((r) => setTimeout(r, 10))
    expect(await signIn.attempt()).toBe('not-connected')
    await new Promise((r) => setTimeout(r, 120))

    expect(calls).toBe(2)
    signIn.stop()
  })

  it('does not take effect when an attempt waiting on the indexer finishes after stop', async () => {
    let release!: () => void
    const signIn = createSignIn(app, {
      // As both bootstraps do: check the signal once the network wait is over.
      connect: async (cli, signal) => {
        calls += 1
        await new Promise<void>((r) => (release = r))
        if (signal.aborted) return false
        cli.service.connection.setState({ isConnected: true, connectionError: null })
        return true
      },
    })

    const attempt = signIn.attempt()
    signIn.stop()
    release()

    expect(await attempt).toBe('not-connected')
    expect(app.service.connection.getState().isConnected).toBe(false)
  })

  it('the real bootstrap attaches nothing for a connect that returns after its signal was aborted', async () => {
    const indexerURL = await app.service.settings.getIndexerURL()
    await app.service.auth.setAppKey(indexerURL, new Uint8Array(32).fill(1))
    app.bootstrap.sdkAuth.adapters.connectWithKey = async () => true
    app.bootstrap.sdkAuth.getLastSdk = () => new Sdk() as never
    const aborted = new AbortController()
    aborted.abort()

    expect(await app.bootstrap.connect(app, aborted.signal)).toBe(false)
    expect(app.service.connection.getState().isConnected).toBe(false)
    expect(await app.bootstrap.connect(app, new AbortController().signal)).toBe(true)
  })

  it('the real bootstrap records which kind of failure left it signed out', async () => {
    const indexerURL = await app.service.settings.getIndexerURL()
    const adapters = app.bootstrap.sdkAuth.adapters
    adapters.createBuilder = async () => {}
    const problem = () => app.service.connection.getState().connectionProblem
    const signal = new AbortController().signal

    expect(await app.bootstrap.connect(app, signal)).toBe(false)
    expect(problem()).toBe('no-account')

    await app.service.auth.setAppKey(indexerURL, new Uint8Array(32).fill(1))
    adapters.connectWithKey = async () => {
      throw new Error('error sending request: connection refused')
    }
    await expect(app.bootstrap.connect(app, signal)).rejects.toThrow('connection refused')
    expect(problem()).toBe('unreachable')

    adapters.connectWithKey = async () => false
    expect(await app.bootstrap.connect(app, signal)).toBe(false)
    expect(problem()).toBe('key-refused')

    // A deleted account: the indexer answers, and the SDK throws its answer.
    adapters.connectWithKey = async () => {
      throw new Error('BuilderError.Error: client error: unknown account')
    }
    expect(await app.bootstrap.connect(app, signal)).toBe(false)
    expect(problem()).toBe('key-refused')

    adapters.connectWithKey = async () => true
    app.bootstrap.sdkAuth.getLastSdk = () => null as never
    expect(await app.bootstrap.connect(app, signal)).toBe(false)
    expect(problem()).toBe('no-client')

    app.bootstrap.sdkAuth.getLastSdk = () => new Sdk() as never
    expect(await app.bootstrap.connect(app, signal)).toBe(true)
    expect(app.service.connection.getState()).toMatchObject({
      isConnected: true,
      connectionError: null,
      connectionProblem: null,
    })
  })

  it('makes no attempt after it is stopped', async () => {
    const net = network()
    const signIn = createSignIn(app, { connect: net.connect, delaysMs: [20] })

    signIn.start()
    await until(() => calls === 1)
    signIn.stop()
    await new Promise((r) => setTimeout(r, 60))

    expect(calls).toBe(1)
  })
})
