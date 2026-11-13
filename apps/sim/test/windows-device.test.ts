import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WindowsDevice } from '../src/devices/windows'
import { Session } from '../src/session'

/*
 * A session waiting for the Windows VM's desktop runs no lease of its own, and
 * a `down` there calls stop on its device. The VM is never reached here: the
 * device's host is swapped for one that records each call.
 */

describe('a Windows device whose session does not hold the VM', () => {
  const session = Session.create('windows-unit-waiting', { fastTimers: true })
  afterAll(() => session.remove())

  test('sends no shutdown or kill, which would stop the session using the VM', async () => {
    const calls: string[] = []
    const record = (name: string) => async () => {
      calls.push(name)
      return {}
    }
    const device = new WindowsDevice('win', session)
    Object.assign(device, {
      host: {
        vm: { state: async () => (calls.push('state'), 'running') },
        attach: record('attach'),
        agent: record('agent'),
      },
    })

    await device.stop()
    await device.kill()

    expect(calls).toEqual([])
  })
})

describe('stopping a Windows device', () => {
  const session = Session.create('windows-unit-stopping', { fastTimers: true })
  afterAll(() => session.remove())

  test('kills nothing until the daemon process has exited, which it does after closing its pipe', async () => {
    const calls: string[] = []
    let polls = 0
    const device = new WindowsDevice('win', session)
    Object.assign(device, {
      holdsLease: () => true,
      host: {
        vm: { state: async () => 'running' },
        attach: async () => {},
        agent: async (path: string, body: { pid?: number }) => {
          calls.push(path === '/alive' ? `/alive ${body.pid}` : path)
          if (path === '/read') return { text: '4242' }
          if (path === '/alive') return { alive: ++polls < 3 }
          return {}
        },
      },
    })

    await device.stop()

    expect(calls).toEqual([
      '/read',
      '/ipc',
      '/alive 4242',
      '/alive 4242',
      '/alive 4242',
      '/kill',
      '/kill',
    ])
  })
})

describe("a Windows device's File Explorer folder", () => {
  const session = Session.create('windows-unit-folder', { fastTimers: true })
  afterAll(() => session.remove())

  /** A device whose agent ends every command with `exitCode` and `stderr`, and records what each was given. */
  function deviceWith(exitCode = 0, stderr = '') {
    const chosen: Array<Record<string, string> | undefined> = []
    const device = new WindowsDevice('win', session)
    Object.assign(device, {
      host: {
        agent: async (_path: string, body: { env?: Record<string, string> }) => {
          chosen.push(body.env)
          return { exitCode, stderr, stdout: '' }
        },
      },
    })
    return { device, chosen }
  }

  test("names a file by the folder in the test account's profile, with Windows separators", () => {
    const { device } = deviceWith()
    expect(device.explorerPath('docs/a.txt')).toBe(
      'C:\\Users\\siatest\\Sia Storage Dev\\docs\\a.txt',
    )
  })

  test("frees and keeps a file by the commands of File Explorer's own menu", async () => {
    const { device, chosen } = deviceWith()
    const file = device.explorerPath('docs/a.txt')

    await device.freeUpSpace('docs/a.txt')
    await device.keepOnDevice('docs/a.txt')

    expect(chosen).toEqual([
      { SIM_FILE: file, SIM_COMMAND: 'Free up space' },
      { SIM_FILE: file, SIM_COMMAND: 'Always keep on this device' },
    ])
  })

  test("gives PowerShell's error when choosing a command fails", async () => {
    const { device } = deviceWith(1, "File Explorer's menu has no Always keep on this device")
    await expect(device.keepOnDevice('a.txt')).rejects.toThrow(
      /Choosing "Always keep on this device" .* failed: File Explorer's menu has no Always keep/,
    )
  })
})

describe('starting a Windows device', () => {
  const session = Session.create('windows-unit-starting', { fastTimers: true })
  afterAll(() => session.remove())

  test('waits for the provider started now, though the daemon kept the folder from before', async () => {
    let log = 'T INFO  [provider] serving root=C:\\Users\\siatest\\Sia\n'
    const device = new WindowsDevice('win', session)
    Object.assign(device, {
      call: async () => ({ id: 'mount' }),
      host: { agent: async () => ({ text: log }) },
    })

    await expect(device.waitForFolder(1, 50)).rejects.toThrow(/File Explorer folder/)

    log += 'T INFO  [provider] serving root=C:\\Users\\siatest\\Sia\n'
    await device.waitForFolder(1, 50)
  })
})

describe("keeping a failed Windows run's evidence", () => {
  const session = Session.create('windows-unit-preserve', { fastTimers: true })
  const dir = mkdtempSync(join(tmpdir(), 'windows-preserve-'))
  afterAll(() => {
    session.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  test('keeps the screenshot and the database when the agent never answers a log read', async () => {
    const device = new WindowsDevice('win', session)
    Object.assign(device, {
      holdsLease: () => true,
      host: {
        vm: {
          state: async () => 'running',
          screenshot: async (path: string) => writeFileSync(path, 'png'),
        },
        attach: async () => {},
        agent: (path: string) => {
          if (path === '/sql/snapshot') return Promise.resolve(new Uint8Array([1, 2, 3]).buffer)
          if (path === '/screenshot') return Promise.reject(new Error('No desktop session'))
          return new Promise(() => {})
        },
      },
    })

    void device.preserve(dir)
    for (let i = 0; i < 50 && !existsSync(join(dir, 'screen.png')); i++) await Bun.sleep(10)

    expect(readFileSync(join(dir, 'screen.png'), 'utf8')).toBe('png')
    expect([...readFileSync(join(dir, 'data.db'))]).toEqual([1, 2, 3])
  })
})

describe("keeping a failed Windows run's evidence for a session that does not hold the VM", () => {
  const session = Session.create('windows-unit-preserve-waiting', { fastTimers: true })
  const dir = mkdtempSync(join(tmpdir(), 'windows-preserve-waiting-'))
  afterAll(() => {
    session.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  test("saves nothing, since what the VM shows is the other session's device", async () => {
    const calls: string[] = []
    const device = new WindowsDevice('win', session)
    Object.assign(device, {
      holdsLease: () => false,
      host: {
        vm: {
          state: async () => 'running',
          screenshot: async (path: string) => (
            calls.push('vm screenshot'),
            writeFileSync(path, 'png')
          ),
        },
        attach: async () => {},
        agent: async (path: string) => (calls.push(path), {}),
      },
    })

    await device.preserve(dir)

    expect(calls).toEqual([])
    expect(existsSync(join(dir, 'screen.png'))).toBe(false)
  })
})

type HeldProgram = { exitCode: number; stdout: string; stderr: string }

/**
 * A Windows device whose agent runs `holdOpen`'s program as a promise. The
 * program opens the file and ends with `endsWith` once a release file is
 * written, or with `fails` at once, having opened nothing. Every other
 * command succeeds. `calls` records each request, and `commands` the command
 * line of each program run.
 */
async function holdingDevice(
  session: Session,
  opts: { fails?: string; endsWith?: HeldProgram; holdsLease?: boolean; profile?: string[] } = {},
) {
  await session.update((s) => {
    s.devices.win = { kind: 'windows', dir: session.state.dir, target: 'D:\\sia\\worktrees\\unit' }
  })
  const calls: Array<{ path: string; body: Record<string, unknown> }> = []
  const commands: string[] = []
  const running: Array<(out: HeldProgram) => void> = []
  const done: HeldProgram = { exitCode: 0, stdout: '', stderr: '' }
  const device = new WindowsDevice('win', session)
  Object.assign(device, {
    holdsLease: () => opts.holdsLease ?? true,
    host: {
      vm: { state: async () => 'running' },
      attach: async () => {},
      mustPs: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      agent: async (path: string, body: Record<string, unknown>) => {
        calls.push({ path, body })
        if (path === '/file/read') return new ArrayBuffer(0)
        if (path === '/read') return { text: '' }
        if (path === '/file/list') return { names: opts.profile ?? [] }
        if (path === '/stat') {
          return {
            exists: !opts.fails && running.length > 0 && String(body.path).includes('held-'),
          }
        }
        if (path === '/file/write') {
          for (const end of running.splice(0)) end(opts.endsWith ?? done)
          return {}
        }
        if (path === '/exec') {
          const line = (body.command as string[]).join(' ')
          commands.push(line)
          if (!line.includes('[IO.File]::Open')) return done
          if (opts.fails) return { exitCode: 1, stdout: '', stderr: opts.fails }
          return new Promise<HeldProgram>((resolve) => running.push(resolve))
        }
        return {}
      },
    },
  })
  return { device, calls, commands, running }
}

describe('a file a Windows device holds open', () => {
  const session = Session.create('windows-unit-holds', { fastTimers: true })
  afterAll(() => session.remove())

  test("is ended by stopping the device, whose kill matches the holding program's command line", async () => {
    const { device, calls, commands } = await holdingDevice(session)
    await device.holdOpen('a.bin')
    const holder = commands.find((c) => c.includes('[IO.File]::Open')) ?? ''

    await device.stop()

    const matches = calls.filter((c) => c.path === '/kill').map((c) => String(c.body.match))
    expect(matches.some((match) => holder.includes(match))).toBe(true)
  })

  test('is closed when the device is handed back', async () => {
    const { device, calls, running } = await holdingDevice(session)
    await device.holdOpen('a.bin')
    await device.holdOpen('b.bin')

    await device.dispose()

    expect(running).toEqual([])
    expect(
      calls.some((c) => c.path === '/file/write' && String(c.body.path).endsWith('-release')),
    ).toBe(true)
  })

  test('cannot be held open a second time while the first program holds it', async () => {
    const { device, commands } = await holdingDevice(session)
    await device.holdOpen('a.bin')

    await expect(device.holdOpen('a.bin')).rejects.toThrow(/already held open/)
    await device.release('a.bin')

    expect(commands.filter((c) => c.includes('[IO.File]::Open'))).toHaveLength(1)
  })

  test("gives PowerShell's error at once when the program cannot open the file", async () => {
    const { device } = await holdingDevice(session, {
      fails: 'The process cannot access the file because it is being used by another process.',
    })
    await expect(device.holdOpen('a.bin')).rejects.toThrow(/cannot access the file/)
  })

  test("gives PowerShell's error when the program holding the file ends in failure", async () => {
    const { device } = await holdingDevice(session, {
      endsWith: { exitCode: 1, stdout: '', stderr: 'Exception calling "Close"' },
    })
    await device.holdOpen('a.bin')
    await expect(device.release('a.bin')).rejects.toThrow(/Exception calling "Close"/)
  })
})

describe("removing a Windows device's File Explorer folder", () => {
  const session = Session.create('windows-unit-remove', { fastTimers: true })
  afterAll(() => session.remove())

  test("runs the provider's remove with the device's data directory, where it logs, and deletes what it left at the folder's name and beside it, and leaves a folder whose name only starts with the folder's", async () => {
    const { device, calls } = await holdingDevice(session, {
      profile: [
        'Documents',
        'Sia Storage Dev',
        'Sia Storage Dev (not uploaded)',
        'Sia Storage Dev (not uploaded 2)',
        'Sia Storage Dev Backup',
        'Sia Storage Dev (not uploaded) old',
      ],
    })
    await (device as unknown as { removeFolder(): Promise<void> }).removeFolder()

    const remove = calls.find((c) => c.path === '/exec')
    expect((remove?.body.env as Record<string, string> | undefined)?.SIA_DATA_DIR).toBe(
      'C:\\Users\\siatest\\sia-sim\\windows-unit-remove\\win\\data',
    )
    expect(calls.filter((c) => c.path === '/file/remove').map((c) => c.body.path)).toEqual([
      'C:\\Users\\siatest\\Sia Storage Dev',
      'C:\\Users\\siatest\\Sia Storage Dev (not uploaded)',
      'C:\\Users\\siatest\\Sia Storage Dev (not uploaded 2)',
    ])
  })
})

describe("a Windows device's write counter", () => {
  const session = Session.create('windows-unit-disk', { fastTimers: true })
  afterAll(() => session.remove())

  function deviceAnswering(out: HeldProgram) {
    const device = new WindowsDevice('win', session)
    Object.assign(device, { host: { agent: async () => out } })
    return device
  }

  test('is the number PowerShell prints', async () => {
    const device = deviceAnswering({ exitCode: 0, stdout: '123456789\r\n', stderr: '' })
    expect(await device.diskWritten()).toBe(123456789)
  })

  test('is refused when PowerShell fails or prints no count', async () => {
    for (const out of [
      { exitCode: 1, stdout: '', stderr: 'Get-CimInstance : Invalid class' },
      { exitCode: 0, stdout: '\r\n', stderr: '' },
      { exitCode: 0, stdout: '-1\r\n', stderr: '' },
    ]) {
      await expect(deviceAnswering(out).diskWritten()).rejects.toThrow(/write counter/)
    }
  })
})

describe("killing a Windows device's daemon", () => {
  const session = Session.create('windows-unit-kill-daemon', { fastTimers: true })
  afterAll(() => session.remove())

  function deviceWithDaemon(lock: string, aliveAnswers: boolean[]) {
    const calls: string[] = []
    const device = new WindowsDevice('win', session)
    Object.assign(device, {
      host: {
        agent: async (path: string, body: { pid?: number }) => {
          calls.push(body.pid ? `${path} ${body.pid}` : path)
          if (path === '/read') return { text: lock }
          if (path === '/alive') return { alive: aliveAnswers.shift() ?? false }
          if (path === '/kill') return { killed: 1 }
          return {}
        },
      },
    })
    return { device, calls }
  }

  test('returns only once the process is gone', async () => {
    const { device, calls } = deviceWithDaemon('4242', [true, true, false])
    await device.killDaemon()
    expect(calls).toEqual(['/read', '/alive 4242', '/kill 4242', '/alive 4242', '/alive 4242'])
  })

  test('refuses when the lock file names no running daemon', async () => {
    await expect(deviceWithDaemon('', []).device.killDaemon()).rejects.toThrow(/no daemon running/)
    await expect(deviceWithDaemon('4242', [false]).device.killDaemon()).rejects.toThrow(
      /no daemon running/,
    )
  })
})
