import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { pipeProof } from '@siastorage/core/lib/ipcEndpoint'
import { connectToIpc, sendIpcCommand } from '../src/ipc'

/*
 * The Windows pipe's hello runs only where `clientEndpoint` finds a pipe file,
 * which is never off Windows. Here it names the Unix socket with a secret, so
 * the real hello runs against a server this test controls.
 */
const mockSecret = 'the secret'
jest.mock('@siastorage/core/lib/ipcEndpoint', () => ({
  ...jest.requireActual('@siastorage/core/lib/ipcEndpoint'),
  clientEndpoint: (sockPath: string) => ({ address: sockPath, secret: mockSecret }),
}))

let tempDir: string
let sockPath: string
let server: net.Server

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sia-ipc-hello-'))
  sockPath = path.join(tempDir, 'test.sock')
})

let restore = () => {}

afterEach(async () => {
  restore()
  restore = () => {}
  await new Promise<void>((r) => server.close(() => r()))
  fs.rmSync(tempDir, { recursive: true, force: true })
})

function listen(onHello: (socket: net.Socket, line: string) => void): Promise<void> {
  server = net.createServer((socket) => {
    socket.once('data', (chunk) => onHello(socket, chunk.toString().split('\n')[0]))
  })
  return new Promise((r) => server.listen(sockPath, r))
}

/** Answers the hello with a valid proof. `then` runs once the answer is written. */
function answer(then: (socket: net.Socket) => void) {
  return (socket: net.Socket, line: string) => {
    const { id, params } = JSON.parse(line)
    void pipeProof(mockSecret, params.nonce).then((proof) => {
      socket.write(`${JSON.stringify({ id, ok: true, result: { proof } })}\n`, () => then(socket))
    })
  }
}

async function failsWithin(ms: number, sending: Promise<unknown>): Promise<void> {
  const started = Date.now()
  await expect(sending).rejects.toThrow()
  expect(Date.now() - started).toBeLessThan(ms)
}

describe('a daemon that exits during or just after the Windows pipe hello', () => {
  it('fails the request at once when it closes before answering', async () => {
    await listen((socket) => socket.destroy())
    await failsWithin(1_000, sendIpcCommand(sockPath, 'ping', {}, 10_000))
  })

  it('fails the request at once when it answers and then closes', async () => {
    await listen(answer((socket) => socket.destroy()))
    await failsWithin(1_000, sendIpcCommand(sockPath, 'ping', {}, 10_000))
  })

  // `holdMountLink` keeps the socket and waits for its close event, which a
  // socket closed during the hello has already sent.
  it('does not hand back a connection that closed while its answer was checked', async () => {
    // Closes the client's socket as the answer arrives, ahead of the hello's
    // own listener, so the close lands while the proof is being checked.
    // The module object itself, which the client's namespace import reads
    // through, rather than this file's namespace, which cannot be patched.
    const realNet: typeof net = jest.requireActual('net')
    const create = realNet.createConnection
    realNet.createConnection = ((...args: Parameters<typeof net.createConnection>) => {
      const socket = create(...args)
      socket.on('data', () => socket.destroy())
      return socket
    }) as typeof net.createConnection
    restore = () => {
      realNet.createConnection = create
    }
    await listen(answer(() => {}))
    await expect(connectToIpc(sockPath, 10_000)).rejects.toThrow(/closed before it was ready/)
  })
})
