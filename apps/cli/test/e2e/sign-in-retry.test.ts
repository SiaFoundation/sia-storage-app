jest.setTimeout(60_000)
import * as fs from 'fs'
import * as http from 'http'
import * as path from 'path'
import type { AddressInfo } from 'net'
import { readState, sendIpcCommand } from '@siastorage/node-adapters'
import { createE2eContext } from './helpers'

/*
 * The real SDK rather than test mode, whose connect never touches a network.
 * The indexer is a local server answering the two requests the SDK's connect
 * makes: `/auth/check`, where 204 accepts the key, and `/hosts`.
 */

let ctx: ReturnType<typeof createE2eContext>
let indexer: http.Server | null = null

afterEach(async () => {
  await ctx.stopDaemon().catch(() => {})
  ctx.cleanup()
  // A held key check keeps its connection open, which `close` would wait on.
  indexer?.closeAllConnections()
  await new Promise<void>((resolve) => (indexer ? indexer.close(() => resolve()) : resolve()))
  indexer = null
})

/** A port nothing listens on yet, so connecting to it is refused as with no network. */
async function unusedPort(): Promise<number> {
  const probe = http.createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

/**
 * `authDelayMs` holds the key check back, as a slow indexer does. `authHeld`
 * holds it until the promise resolves, and one that never does stands in for
 * a network that drops packets. `onAuthCheck` is told when a check arrives.
 */
function startIndexer(
  port: number,
  opts: { authDelayMs?: number; authHeld?: Promise<void>; onAuthCheck?: () => void } = {},
): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const route = new URL(req.url ?? '/', 'http://indexer').pathname
    if (route === '/auth/check') {
      opts.onAuthCheck?.()
      const accept = () => res.writeHead(204).end()
      if (opts.authHeld) void opts.authHeld.then(accept)
      else setTimeout(accept, opts.authDelayMs ?? 0)
    } else if (route === '/hosts') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('[]')
    } else {
      res.writeHead(404).end()
    }
  })
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)))
}

/** What a sign-in leaves behind: the indexer and the app key registered with it. */
function signedInTo(indexerURL: string): void {
  fs.writeFileSync(ctx.paths.storagePath, JSON.stringify({ hasOnboarded: 'true', indexerURL }))
  fs.writeFileSync(
    ctx.paths.secretsPath,
    JSON.stringify({ appKeys: JSON.stringify({ [indexerURL]: '11'.repeat(32) }) }),
  )
}

async function connected(): Promise<boolean> {
  const status = (await sendIpcCommand(ctx.paths.sockPath, 'status', {}, 2_000)) as {
    connected: boolean
  }
  return status.connected
}

describe('a daemon started before the network is up', () => {
  it('signs in once the indexer can be reached, without a restart', async () => {
    ctx = createE2eContext({ testMode: false })
    const port = await unusedPort()
    signedInTo(`http://127.0.0.1:${port}`)

    await ctx.startDaemon()
    expect(await connected()).toBe(false)
    // Long enough for the first attempt to fail and the first retry to be due.
    await new Promise((r) => setTimeout(r, 1_500))
    expect(await connected()).toBe(false)

    indexer = await startIndexer(port)

    const deadline = Date.now() + 30_000
    while (!(await connected()) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250))
    }
    expect(await connected()).toBe(true)
    expect(readState(ctx.paths.statePath)?.connected).toBe(true)
  })
})

describe('the connection a command reports', () => {
  it('is the one the daemon holds, not a state file that missed the sign-in', async () => {
    ctx = createE2eContext({ testMode: false })
    const port = await unusedPort()
    indexer = await startIndexer(port)
    signedInTo(`http://127.0.0.1:${port}`)
    await ctx.sia('daemon', 'start')
    expect(await connected()).toBe(true)

    // As when the daemon could not rewrite the file after signing in.
    const state = readState(ctx.paths.statePath)
    fs.writeFileSync(ctx.paths.statePath, JSON.stringify({ ...state, connected: false }))

    expect((await ctx.sia('status')).stdout).toContain('Connected: yes')
    expect((await ctx.sia('daemon', 'status')).stdout).toContain('Connected: yes')
  })
})

describe('a command run while the daemon signs in', () => {
  it('waits for the sign-in when it started the daemon', async () => {
    ctx = createE2eContext({ testMode: false })
    const port = await unusedPort()
    indexer = await startIndexer(port, { authDelayMs: 2_000 })
    signedInTo(`http://127.0.0.1:${port}`)

    // No daemon is running, so the command starts one.
    const status = await ctx.sia('status')
    expect(status.stdout).toContain('Connected: yes')
  })

  it('waits for the sign-in when another command started the daemon', async () => {
    ctx = createE2eContext({ testMode: false })
    const port = await unusedPort()
    let accept!: () => void
    const authHeld = new Promise<void>((r) => (accept = r))
    indexer = await startIndexer(port, { authHeld })
    signedInTo(`http://127.0.0.1:${port}`)

    // `daemon start` waits on the held key check, so the test pings the socket
    // itself to know the daemon is up and still signing in.
    const starting = ctx.sia('daemon', 'start')
    try {
      await pingUntilUp()

      let statusExited = false
      const status = ctx.sia('status').finally(() => (statusExited = true))
      // Long enough for a command that does not wait to have printed and exited.
      await new Promise((r) => setTimeout(r, 3_000))
      expect(statusExited).toBe(false)

      accept()
      expect((await status).stdout).toContain('Connected: yes')
    } finally {
      accept()
      await starting
    }
  })

  it('does not wait for the sign-in when it only uses the library', async () => {
    ctx = createE2eContext({ testMode: false })
    const port = await unusedPort()
    let accept!: () => void
    const authHeld = new Promise<void>((r) => (accept = r))
    indexer = await startIndexer(port, { authHeld })
    signedInTo(`http://127.0.0.1:${port}`)

    const starting = ctx.sia('daemon', 'start')
    try {
      await pingUntilUp()
      const file = ctx.createTempFile('note.txt', 'hello')
      const folder = path.join(ctx.dataDir, 'to-import')
      fs.mkdirSync(folder)
      fs.writeFileSync(path.join(folder, 'more.txt'), 'more')
      // Each command that skips the wait, in an order where each finds what
      // the one before made, apart from `reset`, which asks to delete the
      // library.
      const commands = [
        ['mkdir', 'docs'],
        ['add', file],
        ['import', folder],
        ['ls'],
        ['search', 'note'],
        ['info', 'note.txt'],
        ['tag', 'note.txt', 'work'],
        ['tags'],
        ['untag', 'note.txt', 'work'],
        ['mv', 'note.txt', 'docs/'],
        ['rm', '-r', 'docs/'],
        ['trash'],
        ['restore', 'docs/'],
        ['config'],
      ]
      for (const args of commands) {
        const started = Date.now()
        const run = await ctx.sia(...args)
        // A command that waited would sit out what is left of the daemon's 15s
        // hold on its first attempt.
        expect({ args, took: Date.now() - started < 5_000 }).toEqual({ args, took: true })
        expect({ args, exitCode: run.exitCode, stderr: run.stderr }).toEqual({
          args,
          exitCode: 0,
          stderr: '',
        })
      }
      // The daemon still holds a request for its first attempt, so the hold
      // lasted through every command above, and one that wrongly waited could
      // not have finished fast because it had run out.
      await expect(sendIpcCommand(ctx.paths.sockPath, 'signInSettled', {}, 500)).rejects.toThrow(
        /timed out/,
      )
    } finally {
      accept()
      await starting
    }
  })

  it('does not wait on a retry that the indexer never answers', async () => {
    ctx = createE2eContext({ testMode: false })
    const port = await unusedPort()
    signedInTo(`http://127.0.0.1:${port}`)

    // The first attempt is refused, which schedules a retry a second later.
    await ctx.startDaemon()
    let checks = 0
    indexer = await startIndexer(port, {
      authHeld: new Promise(() => {}),
      onAuthCheck: () => (checks += 1),
    })
    const deadline = Date.now() + 10_000
    while (checks === 0) {
      if (Date.now() > deadline) throw new Error('the retry never reached the indexer')
      await new Promise((r) => setTimeout(r, 50))
    }

    const started = Date.now()
    const status = await ctx.sia('status')
    expect(status.stdout).toContain('Connected: no')
    // A command that waited on the retry would sit out the CLI's 15s
    // sign-in wait.
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

async function pingUntilUp(): Promise<void> {
  const deadline = Date.now() + 15_000
  for (;;) {
    try {
      await sendIpcCommand(ctx.paths.sockPath, 'ping', {}, 1_000)
      return
    } catch (e) {
      if (Date.now() > deadline) throw e
      await new Promise((r) => setTimeout(r, 50))
    }
  }
}
