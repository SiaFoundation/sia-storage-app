import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { getPaths, startIpcServer, type IpcServer } from '@siastorage/node-adapters'
import type * as Supervisor from '../../src/daemon/supervisor'
import type { ensureDaemon as EnsureDaemon } from '../../src/lib/daemonCommand'

// Spawning writes the pid file, as the daemon does when it takes its lock.
jest.mock('../../src/daemon/spawn', () => ({
  spawnDaemon: (paths: { pidPath: string }) => {
    mockSpawns += 1
    if (mockSpawnWritesPid) {
      jest.requireActual('node:fs').writeFileSync(paths.pidPath, String(process.pid))
    }
  },
}))
let mockSpawns = 0
let mockSpawnWritesPid = true

// A `signInSettled` that runs out the 15s sign-in wait, without the test waiting.
jest.mock('@siastorage/node-adapters', () => {
  const actual = jest.requireActual('@siastorage/node-adapters')
  return {
    ...actual,
    sendIpcCommand: (sockPath: string, method: string, ...rest: unknown[]) => {
      if (method === 'signInSettled') mockTimeouts.budgets.push(rest[1] as number)
      if (method === 'signInSettled' && mockTimeouts.left > 0) {
        mockTimeouts.left -= 1
        mockTimeouts.taken += 1
        // Required here, after `resetModules`, so it is the class the supervisor loaded.
        const { IpcTimeoutError } = require('@siastorage/core/lib/ipcEndpoint')
        return Promise.reject(new IpcTimeoutError(`IPC command '${method}' timed out`))
      }
      return actual.sendIpcCommand(sockPath, method, ...rest)
    },
  }
})
const mockTimeouts = { left: 0, taken: 0, budgets: [] as number[] }

/*
 * A command reaches the daemon through `ensureDaemonRunning`, which waits for
 * the daemon's first sign-in attempt. The daemon here is an IPC server in this
 * process, with this process's pid in the pid file so it reads as running.
 */
describe('a command reaching the daemon', () => {
  let tempDir: string
  let server: IpcServer
  let asked: string[]
  let failSignInSettled: number
  let exiting: jest.SpyInstance
  // Loaded fresh for each test, so the daemon the module last waited on does
  // not carry over from the test before.
  let supervisor: typeof Supervisor
  let ensureDaemon: typeof EnsureDaemon

  beforeEach(async () => {
    asked = []
    failSignInSettled = 0
    mockSpawns = 0
    mockTimeouts.left = 0
    mockTimeouts.taken = 0
    mockTimeouts.budgets = []
    mockSpawnWritesPid = true
    // A daemon that never answers would end in `process.exit`, which in a
    // jest worker ends every test it runs. Thrown instead, it fails this one.
    exiting = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('ensureDaemonRunning gave up and called process.exit')
    })
    jest.resetModules()
    supervisor = require('../../src/daemon/supervisor')
    ensureDaemon = require('../../src/lib/daemonCommand').ensureDaemon
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sia-cli-supervisor-'))
    server = startIpcServer(getPaths(tempDir).sockPath, async (method) => {
      asked.push(method)
      if (method === 'signInSettled' && failSignInSettled-- > 0) throw new Error('Unknown method')
      return method === 'signInSettled' ? { connected: true } : { ok: true }
    })
    await new Promise((r) => setTimeout(r, 50))
  })

  afterEach(() => {
    exiting.mockRestore()
    server.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('waits for the sign-in once per daemon, and again for one that replaced it', async () => {
    const paths = getPaths(tempDir)
    fs.writeFileSync(paths.pidPath, String(process.pid))
    await supervisor.ensureDaemonRunning(paths)
    await supervisor.ensureDaemonRunning(paths)
    expect(asked).toEqual(['ping', 'signInSettled', 'ping'])

    // Another process replaced the daemon between calls.
    fs.writeFileSync(paths.pidPath, String(process.ppid))
    await supervisor.ensureDaemonRunning(paths)
    expect(asked.slice(3)).toEqual(['ping', 'signInSettled'])

    // The daemon exited between calls, so this call starts a new one.
    fs.rmSync(paths.pidPath)
    await supervisor.ensureDaemonRunning(paths)
    expect(mockSpawns).toBe(1)
    expect(asked.slice(5)).toEqual(['ping', 'signInSettled'])
  })

  it('does not ask about the sign-in for a command that only uses the library', async () => {
    const paths = getPaths(tempDir)
    fs.writeFileSync(paths.pidPath, String(process.pid))
    await supervisor.ensureDaemonRunning(paths, { waitForSignIn: false })
    await supervisor.daemonCommand(paths, 'upload', {}, { waitForSignIn: false })
    await ensureDaemon(tempDir, { waitForSignIn: false })
    expect(asked).toEqual(['ping', 'ping', 'upload', 'ping'])
  })

  it('asks again on a later call when the request failed without spending the sign-in wait', async () => {
    const paths = getPaths(tempDir)
    fs.writeFileSync(paths.pidPath, String(process.pid))
    failSignInSettled = 1
    await supervisor.ensureDaemonRunning(paths)
    await supervisor.ensureDaemonRunning(paths)
    await supervisor.ensureDaemonRunning(paths)
    expect(asked).toEqual(['ping', 'signInSettled', 'ping', 'signInSettled', 'ping'])
  })

  it('does not ask again once a request has run out the sign-in wait', async () => {
    const paths = getPaths(tempDir)
    fs.writeFileSync(paths.pidPath, String(process.pid))
    mockTimeouts.left = 1
    await supervisor.ensureDaemonRunning(paths)
    await supervisor.ensureDaemonRunning(paths)
    expect(mockTimeouts.taken).toBe(1)
    expect(mockTimeouts.budgets).toEqual([15_000])
    expect(asked).toEqual(['ping', 'ping'])
  })

  it('waits once for a daemon whose pid file is missing', async () => {
    // Each call finds no pid file and spawns a daemon that, as when another
    // one holds the lock, exits without writing one.
    mockSpawnWritesPid = false
    const paths = getPaths(tempDir)
    await supervisor.ensureDaemonRunning(paths)
    await supervisor.ensureDaemonRunning(paths)
    expect(mockSpawns).toBe(2)
    expect(asked).toEqual(['ping', 'signInSettled', 'ping'])
  })
})
