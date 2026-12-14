import { afterAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Covers how the app runs the provider process: what it starts it with, when
 * it reports the folder mounted, and what quitting and signing out do to it.
 * The provider itself is stood in for by a script that prints `ready` and
 * ends when its standard input closes, as the real one does, and that
 * records the arguments of each run. Electron is mocked, since loading the
 * real module needs its binary, and the data directory is a temporary one.
 * The package's test script runs this file in a bun process of its own, for
 * the reason `updates.test.ts` gives.
 */
const appDir = mkdtempSync(join(tmpdir(), 'win32-test-'))
const dataDir = join(appDir, 'data')
const runs = join(appDir, 'runs.log')
const providerDir = join(appDir, 'native', 'windows', 'provider')
mkdirSync(providerDir, { recursive: true })
mkdirSync(dataDir)
afterAll(() => rmSync(appDir, { recursive: true, force: true }))

/** A file a test creates to have the stand-in's `serve` or `remove` fail. */
const fails = (mode: 'serve' | 'remove') => join(appDir, `${mode}-fails`)
/** A file a test creates to have the stand-in's `remove` exit as one that a program's open file keeps from finishing. */
const pending = join(appDir, 'remove-pending')
/** A file a test creates to have the stand-in's `remove` never exit, as one waiting on a PowerShell call that never returns. */
const hangs = join(appDir, 'remove-hangs')
/** A file a test creates to have the stand-in's `remove` print a line every 100ms for 1.5 seconds and then exit 0, as one deleting a large library's files. */
const slow = join(appDir, 'remove-slow')
/** A file a test creates to have the stand-in's `remove` print a line every 100ms for 600ms and then never exit, as one whose deletes went on until a PowerShell call hung. */
const stalls = join(appDir, 'remove-stalls')
/** A file a test creates to have `serve` behave one of the ways the stand-in below names. */
const serve = (how: 'deaf' | 'dies' | 'flaps' | 'lingers' | 'silent' | 'split' | 'taken') =>
  join(appDir, `serve-${how}`)
writeFileSync(
  join(providerDir, 'main.ts'),
  `import { appendFileSync, existsSync, rmSync } from 'node:fs'
const [mode, ...args] = process.argv.slice(2)
appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ mode, args, socket: process.env.SIA_PROVIDER_SOCKET }) + '\\n')
if (existsSync(${JSON.stringify(appDir)} + '/' + mode + '-fails')) process.exit(3)
if (mode === 'remove' && existsSync(${JSON.stringify(appDir)} + '/remove-hangs')) setInterval(() => {}, 1_000)
else if (mode === 'remove' && existsSync(${JSON.stringify(appDir)} + '/remove-slow')) {
  process.stdout.write('removing\\n')
  setInterval(() => process.stdout.write('removing\\n'), 100)
  setTimeout(() => process.exit(0), 1_500)
} else if (mode === 'remove' && existsSync(${JSON.stringify(appDir)} + '/remove-stalls')) {
  const ticks = setInterval(() => process.stdout.write('removing\\n'), 100)
  setTimeout(() => clearInterval(ticks), 600)
  setInterval(() => {}, 1_000)
} else if (mode === 'remove') process.exit(existsSync(${JSON.stringify(appDir)} + '/remove-pending') ? 2 : 0)
if (existsSync(${JSON.stringify(appDir)} + '/serve-taken')) {
  process.stdout.write('taken\\n')
  process.exit(1)
}
// Exits once after it is ready, as a provider that crashed does.
if (existsSync(${JSON.stringify(appDir)} + '/serve-dies')) {
  rmSync(${JSON.stringify(appDir)} + '/serve-dies')
  setTimeout(() => process.exit(4), 20)
}
// Exits at once with something it started still holding its output open, so
// that its exit is seen well before the end of what it wrote.
if (existsSync(${JSON.stringify(appDir)} + '/serve-lingers')) {
  Bun.spawn(['sleep', '2'], { stdout: 'inherit' })
  process.stdout.write('ready\\n')
  setTimeout(() => process.exit(4), 20)
}
// Exits soon after it is ready, every time.
if (existsSync(${JSON.stringify(appDir)} + '/serve-flaps')) setTimeout(() => process.exit(4), 20)
// Goes on running when its input closes, as a provider that hung does.
if (!existsSync(${JSON.stringify(appDir)} + '/serve-deaf')) process.stdin.on('close', () => {
  appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ mode: 'stopped' }) + '\\n')
  process.exit(0)
})
process.stdin.resume()
if (existsSync(${JSON.stringify(appDir)} + '/serve-split')) {
  process.stdout.write('rea')
  setTimeout(() => process.stdout.write('dy\\n'), 20)
} else if (!existsSync(${JSON.stringify(appDir)} + '/serve-silent')) process.stdout.write('ready\\n')
`,
)

mock.module('electron', () => ({
  app: { getAppPath: () => appDir, getName: () => 'test' },
  Menu: {},
  nativeImage: {},
  nativeTheme: {},
}))
process.env.SIA_DATA_DIR = dataDir

const { createWindowsIntegration, providerScriptPath, removeFolder } = await import('./win32')
const { log } = await import('../log')

const config = {
  shellSocket: join(dataDir, 'provider.sock'),
  runtime: process.execPath,
  domainId: 'sia-dev',
  displayName: 'Sia Storage Dev',
}
const folder = join(homedir(), 'Sia Storage Dev')
const recorded = () =>
  readFileSync(runs, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { mode: string; args?: string[]; socket?: string })
const modes = () => recorded().map((run) => run.mode)

/** Waits up to five seconds for `done` to hold. */
async function until(done: () => boolean): Promise<void> {
  for (let waited = 0; waited < 5_000 && !done(); waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('the Windows folder provider, as the app runs it', () => {
  beforeEach(() => {
    writeFileSync(runs, '')
    for (const name of readdirSync(appDir)) {
      if (/^(serve|remove)-|-fails$/.test(name)) rmSync(join(appDir, name))
    }
  })

  it('starts the provider on the folder in the home directory, is mounted once it says ready, and on quit stops it by closing its input and leaves the folder registered', async () => {
    const platform = createWindowsIntegration()
    expect(platform.status()).toBe('absent')
    expect(platform.mount()).toBeNull()

    await platform.start(config)

    expect(platform.status()).toBe('mounted')
    expect(platform.mountPath()).toBe(folder)
    expect(platform.mount()).toEqual({ id: 'sia-dev' })
    const [run] = recorded()
    expect(run.mode).toBe('serve')
    expect(run.args?.slice(0, 3)).toEqual([folder, 'sia-dev', 'Sia Storage Dev'])
    expect(run.socket).toBe(join(dataDir, 'provider.sock'))

    await platform.stop()

    expect(platform.status()).toBe('absent')
    expect(platform.mountPath()).toBeNull()
    expect(modes()).toEqual(['serve', 'stopped'])
  })

  it.each([
    { name: 'removes the folder on sign-out, after the provider has stopped', left: false },
    {
      name: 'signs out with a library file a program has open still in the folder, for the next provider to delete',
      left: true,
    },
  ])('$name', async ({ left }) => {
    if (left) writeFileSync(pending, '')
    const platform = createWindowsIntegration()
    await platform.start(config)

    await platform.stop({ remove: true })

    expect(platform.status()).toBe('absent')
    expect(modes()).toEqual(['serve', 'stopped', 'remove'])
    expect(recorded()[2].args).toEqual([folder, 'sia-dev'])
  })

  it('removes a folder this launch never served when signing out with its config', async () => {
    const platform = createWindowsIntegration()

    await platform.stop({ remove: true, config })

    expect(platform.status()).toBe('absent')
    expect(modes()).toEqual(['remove'])
    expect(recorded()[0].args).toEqual([folder, 'sia-dev'])
  })

  it('reports an error when removing a folder this launch never served fails, so the wipe is held', async () => {
    writeFileSync(fails('remove'), '')
    const platform = createWindowsIntegration()

    await platform.stop({ remove: true, config })

    expect(platform.status()).toBe('error')
  })

  it('keeps the folder before a reset, since its next rebuild keeps what has not uploaded', async () => {
    expect(await createWindowsIntegration().discard(config.domainId)).toBe(false)
    expect(readFileSync(runs, 'utf8')).toBe('')
  })

  it('removes the folder for an app that was never opened, whose data directory does not exist yet', async () => {
    process.env.SIA_DATA_DIR = join(dataDir, 'never-opened')
    try {
      expect(await removeFolder(config, 5_000)).toBe('done')
      expect(modes()).toEqual(['remove'])
    } finally {
      process.env.SIA_DATA_DIR = dataDir
    }
  })

  it('does not report the mount gone when removing the folder fails, so the wipe is held', async () => {
    writeFileSync(fails('remove'), '')
    const platform = createWindowsIntegration()
    await platform.start(config)

    await platform.stop({ remove: true })

    expect(platform.status()).toBe('error')
  })

  it('ends a removal that does not finish in time and holds the wipe, so signing out never waits on it for good', async () => {
    writeFileSync(hangs, '')
    const platform = createWindowsIntegration({ removeMs: 1_000 })
    await platform.start(config)

    await platform.stop({ remove: true })

    expect(platform.status()).toBe('error')
    expect(modes()).toEqual(['serve', 'stopped', 'remove'])
  })

  it('lets a removal run past the limit for as long as it keeps printing that it is still going', async () => {
    writeFileSync(slow, '')
    const platform = createWindowsIntegration({ removeMs: 500 })
    await platform.start(config)

    await platform.stop({ remove: true })

    expect(platform.status()).toBe('absent')
    expect(modes()).toEqual(['serve', 'stopped', 'remove'])
  })

  it('ends a removal that printed for a while and then went quiet', async () => {
    writeFileSync(stalls, '')
    const platform = createWindowsIntegration({ removeMs: 500 })
    await platform.start(config)

    await platform.stop({ remove: true })

    expect(platform.status()).toBe('error')
    expect(modes()).toEqual(['serve', 'stopped', 'remove'])
  })

  it('reports an error when the provider exits before it is ready', async () => {
    writeFileSync(fails('serve'), '')
    const platform = createWindowsIntegration()

    await platform.start(config)

    expect(platform.status()).toBe('error')
    expect(platform.mount()).toEqual({ id: 'sia-dev' })
    expect(existsSync(join(dataDir, 'provider.log'))).toBe(true)
    await platform.stop()
  })

  it('starts the provider again when it exits after it was ready', async () => {
    writeFileSync(serve('dies'), '')
    const platform = createWindowsIntegration({ restartMs: 10 })
    await platform.start(config)

    const served = () => modes().filter((mode) => mode === 'serve').length
    await until(() => served() === 2 && platform.status() === 'mounted')

    expect(served()).toBe(2)
    expect(platform.status()).toBe('mounted')
    await platform.stop()
    expect(platform.status()).toBe('absent')
  })

  it.each<{ name: string; steadyMs: number; waits: number[] }>([
    {
      name: 'waits twice as long before each start of a provider that keeps exiting soon after it is ready',
      steadyMs: 60_000,
      waits: [10, 20, 40],
    },
    {
      name: 'starts a provider that exits after staying ready a while with the shortest wait again',
      steadyMs: 1,
      waits: [10, 10, 10],
    },
  ])('$name', async ({ steadyMs, waits }) => {
    writeFileSync(serve('flaps'), '')
    const logged: unknown[] = []
    const error = spyOn(log, 'error').mockImplementation((_scope, event, fields) => {
      if (event === 'provider_exited') logged.push(fields?.startingAgainInMs)
    })
    const platform = createWindowsIntegration({ restartMs: 10, steadyMs })

    try {
      await platform.start(config)
      await until(() => logged.length >= 3)
    } finally {
      await platform.stop()
      error.mockRestore()
    }

    expect(logged.slice(0, 3)).toEqual(waits)
  })

  it('ends a provider that goes on running after its input closes', async () => {
    writeFileSync(serve('deaf'), '')
    const platform = createWindowsIntegration({ exitMs: 50 })
    await platform.start(config)

    await platform.stop()

    expect(platform.status()).toBe('absent')
    expect(modes()).toEqual(['serve'])
  })

  it('does not wait on a provider that exited before what it wrote was all read', async () => {
    writeFileSync(serve('lingers'), '')
    const platform = createWindowsIntegration({ restartMs: 60_000 })
    await platform.start(config)
    await new Promise((resolve) => setTimeout(resolve, 200))

    const began = Date.now()
    await platform.stop()

    expect(Date.now() - began).toBeLessThan(1_000)
  })

  it('is mounted when the provider says ready in two pieces', async () => {
    writeFileSync(serve('split'), '')
    const platform = createWindowsIntegration()

    await platform.start(config)

    expect(platform.status()).toBe('mounted')
    await platform.stop()
  })

  it("does not start the provider again when the folder is one of the user's own", async () => {
    writeFileSync(serve('taken'), '')
    const platform = createWindowsIntegration({ restartMs: 10 })

    await platform.start(config)
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(platform.status()).toBe('error')
    expect(modes()).toEqual(['serve'])
    await platform.stop()
  })

  it('does not start the provider again once it was stopped', async () => {
    writeFileSync(fails('serve'), '')
    const platform = createWindowsIntegration({ restartMs: 10 })
    await platform.start(config)

    await platform.stop()
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(modes()).toEqual(['serve'])
  })

  it('is still starting when the provider has not said it is ready in time, and names the mount for the daemon to record', async () => {
    writeFileSync(serve('silent'), '')
    const platform = createWindowsIntegration({ readyMs: 50 })

    await platform.start(config)

    expect(platform.status()).toBe('starting')
    expect(platform.mountPath()).toBeNull()
    expect(platform.mount()).toEqual({ id: 'sia-dev' })
    await platform.stop()
  })
})

describe('where the app finds the provider', () => {
  it("runs the bundled script beside the daemon's in an installed app", () => {
    expect(providerScriptPath(join('install', 'resources', 'app'), 'provider.js')).toBe(
      join('install', 'resources', 'provider.js'),
    )
  })

  it('runs the source in a checkout, whose config names no provider', () => {
    expect(providerScriptPath(join('repo', 'apps', 'desktop'), undefined)).toBe(
      join('repo', 'apps', 'desktop', 'native', 'windows', 'provider', 'main.ts'),
    )
  })
})
