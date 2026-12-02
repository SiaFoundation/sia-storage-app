import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { daemonConnected } from '../../src/lib/daemonCommand'

/*
 * With no daemon answering on the socket, the answer comes from the state
 * file, and only from one the daemon in the pid file wrote.
 */
describe('the connection reported for a daemon that does not answer', () => {
  let tempDir: string
  let sockPath: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sia-cli-connected-'))
    sockPath = path.join(tempDir, 'daemon.sock')
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('is what the state file says when that daemon wrote it', async () => {
    const state = { pid: 41, startedAt: 0, connected: true }
    expect(await daemonConnected(sockPath, state, 41)).toBe(true)
  })

  it('is not connected when the state file belongs to a daemon that is gone', async () => {
    const state = { pid: 41, startedAt: 0, connected: true }
    expect(await daemonConnected(sockPath, state, 42)).toBe(false)
  })

  it('is not connected with no state file', async () => {
    expect(await daemonConnected(sockPath, null, 42)).toBe(false)
  })
})
