import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Covers which helper command each kind of stop runs. Signing out and quitting
 * differ in exactly one way that matters, and getting it wrong leaves the
 * account's file names and downloaded contents in the system's copy. Also
 * covers which domain and agent the daemon is told about, and registering
 * again when the system does not list the domain after a register.
 *
 * The helper is mocked rather than run: it is a signed bundle that talks to
 * fileproviderd, and loading the real module pulls in Electron.
 */
const calls: string[][] = []
let fails = false
let listFails = false
let unregisterFails = false
/** How many registers the helper fails before it succeeds. */
let registerFailures = 0
/** Set, each register waits on it, so a test can quit while one runs. */
let registerGate: Promise<void> | null = null
/** What each `list` answers, in order, before falling back to the registered domain. */
let listAnswers: string[][] = []
/** Stands in for the bare agent the packaging installs. Each test writes it or leaves it out. */
const agentDir = mkdtempSync(join(tmpdir(), 'darwin-test-'))
const finderAgent = join(agentDir, 'Sia Storage Finder Agent')
afterAll(() => rmSync(agentDir, { recursive: true, force: true }))

mock.module('./agent', () => ({
  agentInstalled: () => true,
  finderAgentPath: () => finderAgent,
  runAgent: async (args: string[]) => {
    calls.push(args)
    if (fails) throw new Error('helper refused')
    if (args[0] === 'register' && registerGate) await registerGate
    if (args[0] === 'register' && registerFailures > 0) {
      registerFailures -= 1
      throw new Error('helper refused')
    }
    if (listFails && args[0] === 'list') throw new Error('helper refused')
    if (unregisterFails && args[0] === 'unregister') throw new Error('helper refused')
    // start() re-reads the list to confirm the registration stuck.
    if (args[0] === 'list') return { ok: true, domains: listAnswers.shift() ?? ['sia-dev'] }
    return { ok: true }
  },
}))

const { createDarwinIntegration } = await import('./darwin')

const config = { domainId: 'sia-dev', displayName: 'Sia', shellSocket: '', runtime: '' }

async function mounted() {
  const platform = createDarwinIntegration()
  await platform.start(config)
  calls.length = 0
  return platform
}

describe('stopping the mount', () => {
  beforeEach(() => {
    calls.length = 0
    fails = false
  })

  it('removes the mount when signing out, so the system deletes its copy', async () => {
    const platform = await mounted()

    await platform.stop({ remove: true })

    expect(calls).toEqual([['unregister', 'sia-dev']])
  })

  it('only hides the mount when quitting, so a relaunch keeps downloaded files', async () => {
    const platform = await mounted()

    await platform.stop()

    expect(calls).toEqual([['hide', 'sia-dev']])
  })

  it('removes a mount it is not serving yet when discarding it before a reset', async () => {
    const platform = createDarwinIntegration()

    expect(await platform.discard('sia-dev')).toBe(true)
    expect(calls).toEqual([['unregister', 'sia-dev']])
  })

  it('removes a domain this launch never registered when signing out with its config, if the system lists it', async () => {
    const platform = createDarwinIntegration()
    listAnswers = [['sia-dev']]

    await platform.stop({ remove: true, config })

    expect(calls).toEqual([['list'], ['unregister', 'sia-dev']])
    expect(platform.status()).toBe('absent')
  })

  it('runs no unregister for a domain the system does not list', async () => {
    const platform = createDarwinIntegration()
    listAnswers = [[]]

    await platform.stop({ remove: true, config })

    expect(calls).toEqual([['list']])
    expect(platform.status()).toBe('absent')
  })

  it('reports an error when it cannot ask whether a domain this launch never registered is listed, so the wipe is held', async () => {
    const platform = createDarwinIntegration()
    fails = true

    await platform.stop({ remove: true, config })

    expect(platform.status()).toBe('error')
  })

  it('reports an error when the helper refuses to remove a listed domain this launch never registered, so the wipe is held', async () => {
    const platform = createDarwinIntegration()
    listAnswers = [['sia-dev']]
    unregisterFails = true

    await platform.stop({ remove: true, config })
    unregisterFails = false

    expect(calls).toEqual([['list'], ['unregister', 'sia-dev']])
    expect(platform.status()).toBe('error')
  })

  it('still reports the mount when the helper refuses, so the wipe is held', async () => {
    const platform = await mounted()
    fails = true

    await platform.stop({ remove: true })

    // Reporting absent here would let the library wipe run while the system
    // still holds its copy of this account's files.
    expect(platform.status()).not.toBe('absent')
  })
})

describe('the Finder domain the daemon is told about', () => {
  beforeEach(() => {
    calls.length = 0
    fails = false
    listFails = false
    rmSync(finderAgent, { force: true })
  })

  it('names the registered domain and the bare agent once the mount is up', async () => {
    writeFileSync(finderAgent, '')
    const platform = await mounted()

    expect(platform.mount()).toEqual({ id: 'sia-dev', adapterConfig: finderAgent })
  })

  it('names none when this build has no bare agent', async () => {
    const platform = await mounted()

    expect(platform.mount()).toBeNull()
  })

  it('names the domain when it registered but the check that it stuck failed', async () => {
    writeFileSync(finderAgent, '')
    listFails = true
    const platform = await mounted()

    expect(platform.mount()).toEqual({ id: 'sia-dev', adapterConfig: finderAgent })
  })

  it('names none when registering failed', async () => {
    writeFileSync(finderAgent, '')
    fails = true
    const platform = await mounted()

    expect(platform.mount()).toBeNull()
  })

  it('names none once quitting has hidden the mount', async () => {
    writeFileSync(finderAgent, '')
    const platform = await mounted()

    await platform.stop()

    expect(platform.mount()).toBeNull()
  })
})

describe('a register the system does not keep', () => {
  beforeEach(() => {
    calls.length = 0
    fails = false
    listFails = false
    listAnswers = []
    registerFailures = 0
    writeFileSync(finderAgent, '')
  })

  it('registers again until the system lists the domain', async () => {
    listAnswers = [[], []]
    const platform = createDarwinIntegration([0, 0, 0])

    await platform.start(config)

    expect(calls).toEqual([
      ['register', 'sia-dev', 'Sia'],
      ['list'],
      ['register', 'sia-dev', 'Sia'],
      ['list'],
      ['register', 'sia-dev', 'Sia'],
      ['list'],
    ])
    expect(platform.status()).not.toBe('error')
    expect(platform.mount()).toEqual({ id: 'sia-dev', adapterConfig: finderAgent })
  })

  it('gives up after one register the helper fails unless asked to retry, so launch is not held up', async () => {
    registerFailures = 10
    const platform = createDarwinIntegration([0, 0])

    await platform.start(config)

    expect(calls).toEqual([['register', 'sia-dev', 'Sia']])
    expect(platform.status()).toBe('error')
    expect(platform.mount()).toBeNull()
  })

  it('registers again after the helper fails when asked to, and shows the folder once one sticks', async () => {
    registerFailures = 2
    const platform = createDarwinIntegration([0, 0, 0])

    await platform.start(config, { retryFailed: true })

    expect(calls).toEqual([
      ['register', 'sia-dev', 'Sia'],
      ['register', 'sia-dev', 'Sia'],
      ['register', 'sia-dev', 'Sia'],
      ['list'],
    ])
    expect(platform.status()).not.toBe('error')
    expect(platform.mount()).toEqual({ id: 'sia-dev', adapterConfig: finderAgent })
  })

  it('reports an error once the helper has failed on every register', async () => {
    registerFailures = 10
    const platform = createDarwinIntegration([0, 0])

    await platform.start(config, { retryFailed: true })

    expect(calls.filter(([verb]) => verb === 'register')).toHaveLength(3)
    expect(platform.status()).toBe('error')
    expect(platform.mount()).toBeNull()
  })

  it('reports an error once every register has failed to stick', async () => {
    listAnswers = [[], [], []]
    const platform = createDarwinIntegration([0, 0])

    await platform.start(config)

    expect(calls.filter(([verb]) => verb === 'register')).toHaveLength(3)
    expect(platform.status()).toBe('error')
    expect(platform.mount()).toBeNull()
  })

  it('stops registering when the app quits while it waits to try again', async () => {
    listAnswers = [[]]
    const platform = createDarwinIntegration([60_000])

    const started = platform.start(config)
    // Lets the first register and list run, so the start is waiting to retry.
    while (calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 1))
    await platform.stop()
    await started

    // A register after the hide would put the folder back in Finder with the
    // app gone.
    expect(calls).toEqual([['register', 'sia-dev', 'Sia'], ['list'], ['hide', 'sia-dev']])
    expect(platform.mount()).toBeNull()
  })

  it('keeps a folder registered when the helper fails every register of a remount', async () => {
    const platform = createDarwinIntegration([0, 0])
    await platform.start(config)
    registerFailures = 10

    await platform.start(config, { retryFailed: true })

    expect(calls.filter(([verb]) => verb === 'register')).toHaveLength(4)
    expect(platform.status()).not.toBe('error')
    expect(platform.mount()).toEqual({ id: 'sia-dev', adapterConfig: finderAgent })
  })

  it('reports an error when a remount finds the domain gone from the list', async () => {
    const platform = createDarwinIntegration([0, 0])
    await platform.start(config)
    listAnswers = [[], [], []]

    await platform.start(config, { retryFailed: true })

    expect(platform.status()).toBe('error')
    expect(platform.mount()).toBeNull()
  })

  it('does not check the list after a register the app quit during, so the quit does not wait on it', async () => {
    let release!: () => void
    registerGate = new Promise((resolve) => {
      release = resolve
    })
    const platform = createDarwinIntegration([0])

    try {
      const started = platform.start(config)
      while (calls.length < 1) await new Promise((resolve) => setTimeout(resolve, 1))
      const stopped = platform.stop()
      release()
      await started
      await stopped
    } finally {
      registerGate = null
    }

    expect(calls).toEqual([
      ['register', 'sia-dev', 'Sia'],
      ['hide', 'sia-dev'],
    ])
    expect(platform.mount()).toBeNull()
  })
})
