import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addDevice } from '../src/devices'
import { WindowsDevice, windowsBuild } from '../src/devices/windows'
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

  test('kills nothing until the daemon process has exited, which it does after closing its pipe, then stops what a source or an installed device or a held file left', async () => {
    const calls: string[] = []
    let polls = 0
    const device = new WindowsDevice('win', session)
    Object.assign(device, {
      holdsLease: () => true,
      host: {
        vm: { state: async () => 'running' },
        attach: async () => {},
        agent: async (path: string, body: { pid?: number; match?: string }) => {
          calls.push(
            path === '/alive'
              ? `/alive ${body.pid}`
              : path === '/kill'
                ? `/kill ${body.match}`
                : path,
          )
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
      '/kill D:\\sia\\worktrees\\',
      '/kill C:\\Users\\siatest\\AppData\\Local\\SiaStorageTestApp\\',
      '/kill C:\\Users\\siatest\\sia-sim\\',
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

  test("waits for the provider started now, though the daemon kept the folder from before, and gives the provider's log when it times out", async () => {
    let log = 'T INFO  [provider] serving root=C:\\Users\\siatest\\Sia\n'
    const device = new WindowsDevice('win', session)
    Object.assign(device, {
      call: async () => ({ id: 'mount' }),
      host: { agent: async () => ({ text: log }) },
    })

    await expect(device.waitForFolder(1, 50)).rejects.toThrow(
      /File Explorer folder\nprovider\.log:\nT INFO {2}\[provider\] serving/,
    )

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

const INSTALL_ROOT = 'C:\\Users\\siatest\\AppData\\Local\\SiaStorageTestApp'
const INSTALLED_KEY = 'C:\\Users\\siatest\\sia-sim\\installed-test-app.key'

/**
 * A Windows device whose host records every call and never reaches the VM.
 * Its agent runs `holdOpen`'s program as a promise, which opens the file and
 * ends with `endsWith` once a release file is written, or with `fails` at
 * once, having opened nothing. Every other command succeeds. The profile
 * folder lists `profile`. With `installed` or `bun` set it runs the installed
 * test build, its install folder lists `versions`, and it and what is in it
 * exist unless `rootExists` is false, and the VM holds `key` as the installed build's key.
 * The VM's own Bun is `vmBun`, and Setup.exe fails with `setupFails`. `calls` records each agent request, `commands`
 * the command line of each program run, and `scripts` each PowerShell script
 * run over SSH.
 */
async function fakeDevice(
  session: Session,
  opts: {
    fails?: string
    endsWith?: HeldProgram
    holdsLease?: boolean
    profile?: string[]
    installed?: boolean
    bun?: string
    versions?: string[]
    key?: string
    rootExists?: boolean
    vmBun?: string
    setupFails?: string
  } = {},
) {
  const installed = opts.installed || opts.bun !== undefined
  await session.update((s) => {
    s.devices.win = {
      kind: 'windows',
      dir: session.state.dir,
      target: 'D:\\sia\\worktrees\\unit',
      ...(installed ? { installed: { bun: opts.bun ?? null } } : {}),
    }
  })
  const calls: Array<{ path: string; body: Record<string, unknown> }> = []
  const commands: string[] = []
  const scripts: string[] = []
  const running: Array<(out: HeldProgram) => void> = []
  const done: HeldProgram = { exitCode: 0, stdout: '', stderr: '' }
  const device = new WindowsDevice('win', session)
  Object.assign(device, {
    holdsLease: () => opts.holdsLease ?? true,
    host: {
      vm: { state: async () => 'running' },
      attach: async () => {},
      mustPs: async () => `${opts.vmBun ?? '1.4.4'}\r\n`,
      ps: async (script: string) => {
        scripts.push(script)
        return done
      },
      agent: async (path: string, body: Record<string, unknown>) => {
        calls.push({ path, body })
        if (path === '/file/read') return new ArrayBuffer(0)
        if (path === '/read') return { text: body.path === INSTALLED_KEY ? (opts.key ?? '') : '' }
        if (path === '/file/list') {
          if (body.path === INSTALL_ROOT) return { names: opts.versions ?? ['app-0.0.3-rc0002'] }
          return { names: opts.profile ?? [] }
        }
        if (path === '/stat') {
          if (String(body.path).startsWith(INSTALL_ROOT)) return { exists: opts.rootExists ?? true }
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
          if (opts.setupFails && line.includes('*-setup.exe')) {
            return { exitCode: 1, stdout: '', stderr: opts.setupFails }
          }
          if (!line.includes('[IO.File]::Open')) return done
          if (opts.fails) return { exitCode: 1, stdout: '', stderr: opts.fails }
          return new Promise<HeldProgram>((resolve) => running.push(resolve))
        }
        return {}
      },
    },
  })
  return { device, calls, commands, scripts, running }
}

describe('a file a Windows device holds open', () => {
  const session = Session.create('windows-unit-holds', { fastTimers: true })
  afterAll(() => session.remove())

  test("is ended by stopping the device, whose kill matches the holding program's command line", async () => {
    const { device, calls, commands } = await fakeDevice(session)
    await device.holdOpen('a.bin')
    const holder = commands.find((c) => c.includes('[IO.File]::Open')) ?? ''

    await device.stop()

    const matches = calls.filter((c) => c.path === '/kill').map((c) => String(c.body.match))
    expect(matches.some((match) => holder.includes(match))).toBe(true)
  })

  test('is closed when the device is handed back', async () => {
    const { device, calls, running } = await fakeDevice(session)
    await device.holdOpen('a.bin')
    await device.holdOpen('b.bin')

    await device.dispose()

    expect(running).toEqual([])
    expect(
      calls.some((c) => c.path === '/file/write' && String(c.body.path).endsWith('-release')),
    ).toBe(true)
  })

  test('cannot be held open a second time while the first program holds it', async () => {
    const { device, commands } = await fakeDevice(session)
    await device.holdOpen('a.bin')

    await expect(device.holdOpen('a.bin')).rejects.toThrow(/already held open/)
    await device.release('a.bin')

    expect(commands.filter((c) => c.includes('[IO.File]::Open'))).toHaveLength(1)
  })

  test("gives PowerShell's error at once when the program cannot open the file", async () => {
    const { device } = await fakeDevice(session, {
      fails: 'The process cannot access the file because it is being used by another process.',
    })
    await expect(device.holdOpen('a.bin')).rejects.toThrow(/cannot access the file/)
  })

  test("gives PowerShell's error when the program holding the file ends in failure", async () => {
    const { device } = await fakeDevice(session, {
      endsWith: { exitCode: 1, stdout: '', stderr: 'Exception calling "Close"' },
    })
    await device.holdOpen('a.bin')
    await expect(device.release('a.bin')).rejects.toThrow(/Exception calling "Close"/)
  })
})

describe("removing a Windows device's File Explorer folder", () => {
  const session = Session.create('windows-unit-remove', { fastTimers: true })
  afterAll(() => session.remove())

  test("runs the provider's remove from source with the device's data directory, where it logs, and deletes what it left at the folder's name and beside it, and leaves a folder whose name only starts with the folder's, for the folder of the build the device runs", async () => {
    for (const [installed, folder, domain] of [
      [false, 'Sia Storage Dev', 'sia-dev'],
      [true, 'Sia Storage Test', 'sia-test'],
    ] as const) {
      const { device, calls } = await fakeDevice(session, {
        installed,
        profile: [
          'Documents',
          folder,
          `${folder} (not uploaded)`,
          `${folder} (not uploaded 2)`,
          `${folder} Backup`,
          `${folder} (not uploaded) old`,
        ],
      })
      await (device as unknown as { removeFolder(): Promise<void> }).removeFolder()

      const remove = calls.find((c) => c.path === '/exec')
      expect(remove?.body.command).toEqual([
        'C:\\Tools\\bun\\bun.exe',
        'D:\\sia\\worktrees\\unit\\apps\\desktop\\native\\windows\\provider\\main.ts',
        'remove',
        `C:\\Users\\siatest\\${folder}`,
        domain,
      ])
      expect((remove?.body.env as Record<string, string> | undefined)?.SIA_DATA_DIR).toBe(
        'C:\\Users\\siatest\\sia-sim\\windows-unit-remove\\win\\data',
      )
      expect(calls.filter((c) => c.path === '/file/remove').map((c) => c.body.path)).toEqual([
        `C:\\Users\\siatest\\${folder}`,
        `C:\\Users\\siatest\\${folder} (not uploaded)`,
        `C:\\Users\\siatest\\${folder} (not uploaded 2)`,
      ])
    }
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

describe('choosing the build a Windows device runs', () => {
  test('is recorded on the device when it is added, from the environment then', async () => {
    const saved = { build: process.env.SIM_WINDOWS_BUILD, bun: process.env.SIM_WINDOWS_RUNTIME }
    const added = Session.create(`windows-unit-add-${process.pid}`, { fastTimers: true })
    try {
      process.env.SIM_WINDOWS_BUILD = 'installed'
      process.env.SIM_WINDOWS_RUNTIME = '1.3.14'
      await addDevice(added, 'win', 'windows')
      delete process.env.SIM_WINDOWS_BUILD
      delete process.env.SIM_WINDOWS_RUNTIME

      expect(Session.load(added.name)?.state.devices.win.installed).toEqual({ bun: '1.3.14' })
    } finally {
      for (const [name, value] of [
        ['SIM_WINDOWS_BUILD', saved.build],
        ['SIM_WINDOWS_RUNTIME', saved.bun],
      ] as const) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      added.remove()
    }
  })

  test('runs from source unless the installed build is chosen', () => {
    expect(windowsBuild({})).toBeNull()
    expect(windowsBuild({ SIM_WINDOWS_BUILD: 'source' })).toBeNull()
  })

  test("chooses the installed test build, shipping the VM's Bun or the version named", () => {
    expect(windowsBuild({ SIM_WINDOWS_BUILD: 'installed' })).toEqual({ bun: null })
    expect(windowsBuild({ SIM_WINDOWS_BUILD: 'installed', SIM_WINDOWS_RUNTIME: '1.3.14' })).toEqual(
      { bun: '1.3.14' },
    )
  })

  test('refuses a Bun version for a source build, which ships none', () => {
    expect(() => windowsBuild({ SIM_WINDOWS_RUNTIME: '1.3.14' })).toThrow(
      'SIM_WINDOWS_BUILD=installed',
    )
  })

  test('refuses a build or a version it does not know', () => {
    expect(() => windowsBuild({ SIM_WINDOWS_BUILD: 'beta' })).toThrow('source or installed')
    expect(() =>
      windowsBuild({ SIM_WINDOWS_BUILD: 'installed', SIM_WINDOWS_RUNTIME: 'latest' }),
    ).toThrow('Bun version')
  })
})

describe('a Windows device on the installed test build', () => {
  const session = Session.create('windows-unit-installed', { fastTimers: true })
  afterAll(() => session.remove())

  const ROOT = INSTALL_ROOT
  const KEY = INSTALLED_KEY
  const COMMIT = Bun.spawnSync(['git', 'rev-parse', 'HEAD']).stdout.toString().trim()
  type Buns = { built: string; shipped: string }
  const BUNS: Buns = { built: '1.4.4', shipped: '1.4.4' }

  /** A device on the installed test build, with what its tests call directly. */
  async function installedDevice(opts: Parameters<typeof fakeDevice>[1] = {}) {
    const fake = await fakeDevice(session, { installed: true, ...opts })
    const inner = fake.device as unknown as {
      launch(networkUrl: string): Promise<void>
      installerKey(commit: string, buns: Buns): string
      install(commit: string, buns: Buns): Promise<void>
      build(commit: string, buns: Buns): Promise<void>
      buns(installed: { bun: string | null }): Promise<Buns>
    }
    const key = inner.installerKey(COMMIT, BUNS)
    const install = () => inner.install(COMMIT, BUNS)
    return { ...fake, key, install, inner }
  }

  test('refuses an install folder holding no version or more than one', async () => {
    for (const versions of [[], ['app-0.0.3-rc0001', 'app-0.0.3-rc0002']]) {
      const { device } = await installedDevice({ versions })
      await expect(device.takeFolderDown()).rejects.toThrow(
        `holds ${versions.length} versions of the test build`,
      )
    }
  })

  test('installs nothing when the VM already holds this build', async () => {
    const { key } = await installedDevice()
    const { calls, install } = await installedDevice({ key })

    await install()

    expect(calls.map((c) => c.path)).toEqual(['/read', '/file/list', '/stat'])
  })

  test('installs again when the VM holds another build, none, or an install folder that lost the app, stopping the copy Setup.exe starts, and records the build only once it is in', async () => {
    const { key: held } = await installedDevice()
    for (const opts of [
      { key: 'another' },
      { key: held, rootExists: false },
      { key: held, versions: [] },
    ]) {
      const { calls: all, key, install } = await installedDevice(opts)

      await install()

      // Each case reads the key and the install folder first, in as many calls as it needs.
      const calls = all.slice(all.findIndex((c) => c.path === '/file/remove'))
      expect(calls.map((c) => c.path)).toEqual([
        '/file/remove',
        '/kill',
        '/exec',
        '/kill',
        '/file/write',
      ])
      expect([calls[1].body.match, calls[3].body.match]).toEqual([`${ROOT}\\`, `${ROOT}\\`])
      expect((calls[2].body.env as Record<string, string>).SIM_INSTALLER).toBe(
        'D:\\sia\\worktrees\\unit\\apps\\desktop\\dist\\win32\\Sia Storage Test installer',
      )
      expect(calls[4].body.path).toBe(KEY)
      expect(Buffer.from(String(calls[4].body.base64), 'base64').toString()).toBe(key)
    }
  })

  test("records no build when Setup.exe fails, so the next start installs again, and gives Squirrel's log", async () => {
    const { calls, install } = await installedDevice({ setupFails: 'Setup.exe exited with 1: ...' })

    await expect(install()).rejects.toThrow('Setup.exe exited with 1: ...')

    expect(calls.map((c) => c.path)).not.toContain('/file/write')
    const script = (calls.find((c) => c.path === '/exec')?.body.command as string[]).at(-1)
    expect(script).toContain("'SquirrelTemp\\Squirrel-Install.log'")
    expect(script).toContain('Get-Content $log -Tail 20')
  })

  test("builds with the VM's own Bun and ships it unless one is named, so a new Bun in the VM builds the installer again, even with the shipped one fixed", async () => {
    const { inner } = await installedDevice({ vmBun: '1.4.5' })

    expect(await inner.buns({ bun: null })).toEqual({ built: '1.4.5', shipped: '1.4.5' })
    expect(await inner.buns({ bun: '1.3.14' })).toEqual({ built: '1.4.5', shipped: '1.3.14' })
    const key = (built: string, shipped: string) => inner.installerKey(COMMIT, { built, shipped })
    expect(key('1.4.5', '1.4.5')).not.toBe(key('1.4.4', '1.4.4'))
    expect(key('1.4.5', '1.3.14')).not.toBe(key('1.4.4', '1.3.14'))
    const broken = await installedDevice({ vmBun: 'bun: command not found' })
    await expect(broken.inner.buns({ bun: null })).rejects.toThrow(
      `The VM's Bun printed "bun: command not found" for its version`,
    )
  })

  test("drops the source build's stamp when it builds the installer, since both bundle into one folder, and the installer's own when its Setup.exe is gone, and fetches and ships a Bun the device names, while a source device builds no installer", async () => {
    const vm = await installedDevice()
    await vm.inner.build(COMMIT, BUNS)

    expect(vm.scripts[0]).toContain(
      "if (-not (Test-Path 'D:\\sia\\worktrees\\unit\\apps\\desktop\\dist\\win32\\Sia Storage Test installer\\*-setup.exe')) {\n  Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $cache 'installer.key')",
    )
    const step = vm.scripts[0].slice(vm.scripts[0].indexOf("Step 'installer'"))
    expect(step).toContain(
      "Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $cache 'build.key')",
    )
    expect(step).toContain('build/win32.ts test --no-provider-check')
    expect(vm.scripts[0]).not.toContain("Step 'build'")
    expect(vm.scripts[0]).not.toContain('Invoke-WebRequest')

    const named = await installedDevice({ bun: '1.3.14' })
    await named.inner.build(COMMIT, { built: '1.4.4', shipped: '1.3.14' })

    expect(named.scripts[0]).toContain(
      "Invoke-WebRequest 'https://github.com/oven-sh/bun/releases/download/bun-v1.3.14/bun-windows-x64.zip'",
    )
    expect(named.scripts[0]).toContain(
      "build/win32.ts test --runtime 'C:\\Tools\\bun-1.3.14\\bun.exe' --no-provider-check",
    )

    const source = await fakeDevice(session)
    await (source.device as unknown as { build(c: string, s: null): Promise<void> }).build(
      COMMIT,
      null,
    )

    expect(source.scripts[0]).toContain("Step 'build'")
    expect(source.scripts[0]).not.toContain("Step 'installer'")
    expect(source.scripts[0]).not.toContain('Invoke-WebRequest')
  })
})

describe('a Windows device from source and installed', () => {
  const session = Session.create('windows-unit-kinds', { fastTimers: true })
  afterAll(() => session.remove())

  const SOURCE = 'D:\\sia\\worktrees\\unit'
  const APP = `${INSTALL_ROOT}\\app-0.0.3-rc0002`
  const kinds = [
    {
      installed: false,
      processes: 'D:\\sia\\worktrees\\',
      app: [`${SOURCE}\\node_modules\\electron\\dist\\electron.exe`, `${SOURCE}\\apps\\desktop`],
      daemon: {
        SIA_DAEMON_SCRIPT: `${SOURCE}\\apps\\cli\\src\\index.ts`,
        SIA_DAEMON_RUNTIME: 'C:\\Tools\\bun\\bun.exe',
      },
      provider: [
        'C:\\Tools\\bun\\bun.exe',
        `${SOURCE}\\apps\\desktop\\native\\windows\\provider\\main.ts`,
      ],
      folder: 'C:\\Users\\siatest\\Sia Storage Dev',
      domain: 'sia-dev',
      process: 'electron',
    },
    {
      installed: true,
      processes: `${INSTALL_ROOT}\\`,
      app: [`${APP}\\SiaStorageTest.exe`],
      daemon: {} as Record<string, string>,
      provider: [`${APP}\\resources\\Sia Storage Test Sync.exe`, `${APP}\\resources\\provider.js`],
      folder: 'C:\\Users\\siatest\\Sia Storage Test',
      domain: 'sia-test',
      process: 'SiaStorageTest',
    },
  ]

  test('launches the app with the daemon from source only when the app is, and opens its window the same way', async () => {
    for (const kind of kinds) {
      const { device, calls } = await fakeDevice(session, { installed: kind.installed })
      Object.assign(device, { isRunning: async () => true })

      await (device as unknown as { launch(url: string): Promise<void> }).launch(
        'http://10.211.55.2:4000',
      )
      await device.openWindow()

      const spawns = calls.filter((c) => c.path === '/spawn').map((c) => c.body)
      expect(spawns.map((b) => b.command)).toEqual([kind.app, kind.app])
      const env = spawns[0].env as Record<string, string>
      expect(env.SIA_MOCK_NETWORK_URL).toBe('http://10.211.55.2:4000')
      const daemon = Object.entries(env).filter(([name]) => name.startsWith('SIA_DAEMON_'))
      expect(Object.fromEntries(daemon)).toEqual(kind.daemon)
    }
  })

  test("stops only the app's own processes and takes the folder down with the provider the app runs", async () => {
    for (const kind of kinds) {
      const { device, calls } = await fakeDevice(session, { installed: kind.installed })

      await device.takeFolderDown()

      expect(calls.filter((c) => c.path === '/kill').map((c) => c.body.match)).toEqual([
        kind.processes,
      ])
      expect(calls.find((c) => c.path === '/exec')?.body.command).toEqual([
        ...kind.provider,
        'remove',
        kind.folder,
        kind.domain,
      ])
    }
  })

  test("signs out through the app's windows, found by the name of the process the app runs as", async () => {
    for (const kind of kinds) {
      const { device, calls } = await fakeDevice(session, { installed: kind.installed })
      Object.assign(device, { openWindow: async () => {} })

      await device.signOut()

      expect(
        (calls.find((c) => c.path === '/exec')?.body.env as Record<string, string>).SIM_APP_PROCESS,
      ).toBe(kind.process)
    }
  })
})
