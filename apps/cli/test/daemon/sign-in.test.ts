import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Sdk } from '@siafoundation/sia-storage'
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

  it('settles once the attempt running ends, and makes no attempt of its own', async () => {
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
