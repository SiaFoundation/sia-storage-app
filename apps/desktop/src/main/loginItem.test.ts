import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SystemStatus } from './loginItem'

/*
 * The login item against a stand-in for the system's registration, which
 * records each change and reports whatever status the test gives it.
 */

// Set before the imports: the logger fixes its file path when it loads, and
// without this it would write into a real library directory.
const inheritedDataDir = process.env.SIA_DATA_DIR
const dir = mkdtempSync(join(tmpdir(), 'desktop-login-item-'))
process.env.SIA_DATA_DIR = dir

mock.module('electron', () => ({
  app: { getName: () => 'sia.storage.desktop.dev', isPackaged: false },
}))

const {
  createLoginItem,
  electronLoginItemSystem,
  enabledByDefault,
  OPENED_AT_LOGIN_ARG,
  parseRegBinary,
  relaunchArgs,
  wasOpenedAtLogin,
  windowsLaunch,
  windowsStatus,
} = await import('./loginItem')

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
  if (inheritedDataDir === undefined) delete process.env.SIA_DATA_DIR
  else process.env.SIA_DATA_DIR = inheritedDataDir
})

const choiceFile = join(dir, 'open-at-login.json')

function fakeSystem(initial: SystemStatus = 'not-registered') {
  const fake = {
    current: initial,
    /** What `set` changes the status to, so a test can stand in for a refusal. */
    onSet: (on: boolean): SystemStatus => (on ? 'enabled' : 'not-registered'),
    sets: [] as boolean[],
    settingsOpened: 0,
    status: async () => fake.current,
    set: (on: boolean) => {
      fake.sets.push(on)
      fake.current = fake.onSet(on)
    },
    openSettings: () => {
      fake.settingsOpened++
    },
  }
  return fake
}

const hasAccount = async () => true
const noAccount = async () => false

beforeEach(() => rmSync(choiceFile, { force: true }))

describe('enabledByDefault', () => {
  it('turns it on for the beta and shipping builds only', () => {
    expect(enabledByDefault('prod')).toBe(true)
    expect(enabledByDefault('beta')).toBe(true)
    expect(enabledByDefault('dev')).toBe(false)
    expect(enabledByDefault('test')).toBe(false)
  })
})

describe('status', () => {
  it('reads not-found as off and requires-approval as needing approval', async () => {
    const system = fakeSystem('not-found')
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    expect(await item.status()).toBe('off')
    system.current = 'requires-approval'
    expect(await item.status()).toBe('needs-approval')
    system.current = 'enabled'
    expect(await item.status()).toBe('on')
  })
})

describe('applyDefault', () => {
  it('turns the login item on the first time the Mac has an account', async () => {
    const system = fakeSystem()
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    await item.applyDefault(hasAccount)
    expect(system.sets).toEqual([true])
    expect(await item.status()).toBe('on')
    expect(existsSync(choiceFile)).toBe(true)
  })

  it('waits for an account before turning anything on', async () => {
    const system = fakeSystem()
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    await item.applyDefault(noAccount)
    expect(system.sets).toEqual([])
    expect(existsSync(choiceFile)).toBe(false)
  })

  it('leaves a login item the user turned off alone', async () => {
    const system = fakeSystem('enabled')
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    await item.set(false)
    await item.applyDefault(hasAccount)
    expect(system.sets).toEqual([false])
    expect(await item.status()).toBe('off')
  })

  it('leaves the switch off when the user turns it off while the account check is pending', async () => {
    const system = fakeSystem()
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    const account = Promise.withResolvers<boolean>()
    const applying = item.applyDefault(() => account.promise)
    await item.set(false)
    account.resolve(true)
    await applying
    expect(system.sets).toEqual([false])
    expect(await item.status()).toBe('off')
  })

  it('leaves the switch off when the user turns it off while the status is being read', async () => {
    const system = fakeSystem()
    const reading = Promise.withResolvers<SystemStatus>()
    system.status = () => reading.promise
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    const applying = item.applyDefault(hasAccount)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const turningOff = item.set(false)
    reading.resolve('not-registered')
    await Promise.all([applying, turningOff])
    expect(system.sets).toEqual([false])
  })

  it('asks for the account only while the default is still to apply', async () => {
    const system = fakeSystem()
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    const asked = mock(hasAccount)
    await item.applyDefault(asked)
    await item.applyDefault(asked)
    expect(asked).toHaveBeenCalledTimes(1)
  })

  it('does nothing in a build that does not default to it', async () => {
    const system = fakeSystem()
    const asked = mock(hasAccount)
    const item = createLoginItem({ system, enableByDefault: false, choiceFile })
    await item.applyDefault(asked)
    expect(asked).not.toHaveBeenCalled()
    expect(system.sets).toEqual([])
  })

  it('does not register again over a login item turned off in System Settings', async () => {
    const system = fakeSystem('requires-approval')
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    await item.applyDefault(hasAccount)
    expect(system.sets).toEqual([])
    expect(system.settingsOpened).toBe(0)
  })
})

describe('set', () => {
  it('answers with the status the system reports after the change', async () => {
    const system = fakeSystem()
    system.onSet = () => 'not-found'
    const item = createLoginItem({ system, enableByDefault: false, choiceFile })
    expect(await item.set(true)).toBe('off')
  })

  it('opens System Settings when turning on a login item the user turned off there', async () => {
    const system = fakeSystem('requires-approval')
    system.onSet = () => 'requires-approval'
    const item = createLoginItem({ system, enableByDefault: false, choiceFile })
    expect(await item.set(true)).toBe('needs-approval')
    expect(system.settingsOpened).toBe(1)
  })
})

/**
 * Electron's calls on Windows, against a stand-in for the Run registry entry
 * that answers `openAtLogin` only when asked with the program and arguments
 * it was set with, as Electron does, and for the entry's StartupApproved
 * value, which Settings writes when the user switches the entry.
 */
function fakeWindows() {
  const fake = {
    entry: null as { path: string; args: string[]; name: string } | null,
    /** The StartupApproved value, absent until Settings writes one. */
    approval: null as Uint8Array | null,
    getLoginItemSettings: (options?: { path?: string; args?: string[] }) =>
      ({
        openAtLogin:
          fake.entry !== null &&
          fake.entry.path === options?.path &&
          fake.entry.args.join(' ') === (options?.args ?? []).join(' '),
      }) as Electron.LoginItemSettings,
    setLoginItemSettings: (settings: Electron.Settings) => {
      fake.entry = settings.openAtLogin
        ? { path: settings.path ?? '', args: settings.args ?? [], name: settings.name ?? '' }
        : null
      // Electron's `enabled` defaults to true, which approves the entry again.
      if (settings.openAtLogin && settings.enabled !== false) fake.approval = null
    },
    readApproval: async (name: string) => (fake.entry?.name === name ? fake.approval : null),
  }
  return fake
}

const AUMID = 'com.squirrel.SiaStorageApp.SiaStorage'
const APP_EXE = 'C:\\Users\\pat\\AppData\\Local\\SiaStorage\\app-1.2.0\\SiaStorage.exe'
const LAUNCHER = 'C:\\Users\\pat\\AppData\\Local\\SiaStorage\\SiaStorage.exe'
const TURNED_OFF = Uint8Array.from([3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
const TURNED_ON = Uint8Array.from([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])

function windowsItem(
  fake: ReturnType<typeof fakeWindows>,
  opts: { enableByDefault?: boolean; openSettings?: () => void } = {},
) {
  const system = electronLoginItemSystem('win32', fake, opts.openSettings ?? (() => {}), {
    launch: windowsLaunch(LAUNCHER, AUMID),
    readApproval: fake.readApproval,
  })
  return createLoginItem({ system, enableByDefault: opts.enableByDefault ?? false, choiceFile })
}

describe('the login item on Windows', () => {
  it('registers the program it is given, with the startup argument, under the AppUserModelID', async () => {
    const fake = fakeWindows()
    const item = windowsItem(fake)
    expect(await item.status()).toBe('off')

    expect(await item.set(true)).toBe('on')
    expect(fake.entry).toEqual({
      path: LAUNCHER,
      args: [OPENED_AT_LOGIN_ARG],
      name: AUMID,
    })

    expect(await item.set(false)).toBe('off')
    expect(fake.entry).toBeNull()
  })

  it('reads an entry with no StartupApproved value as on, as Windows runs it', async () => {
    const fake = fakeWindows()
    const item = windowsItem(fake)
    await item.set(true)

    expect(fake.approval).toBeNull()
    expect(await item.status()).toBe('on')
  })

  it('reads an entry turned off in Settings as needing approval, and the switch turns it back on', async () => {
    const fake = fakeWindows()
    let settingsOpened = 0
    const item = windowsItem(fake, { openSettings: () => settingsOpened++ })
    await item.set(true)
    fake.approval = TURNED_OFF
    expect(await item.status()).toBe('needs-approval')

    expect(await item.set(true)).toBe('on')
    expect(settingsOpened).toBe(0)
  })

  it('refuses to stand up on Windows without the Run entry', () => {
    expect(() => electronLoginItemSystem('win32', fakeWindows(), () => {})).toThrow(/Run entry/)
  })

  it("reads the status from Electron's answer and the value together", () => {
    expect(windowsStatus(false, null)).toBe('not-registered')
    expect(windowsStatus(false, TURNED_OFF)).toBe('not-registered')
    expect(windowsStatus(true, null)).toBe('enabled')
    expect(windowsStatus(true, new Uint8Array())).toBe('enabled')
    expect(windowsStatus(true, TURNED_ON)).toBe('enabled')
    expect(windowsStatus(true, TURNED_OFF)).toBe('requires-approval')
    expect(windowsStatus(true, Uint8Array.from([1, 0]))).toBe('requires-approval')
  })

  it('reads the value out of what reg.exe prints', () => {
    const output =
      '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run\r\n' +
      `    ${AUMID}    REG_BINARY    030000004A2B1C00\r\n\r\n`

    expect(parseRegBinary(output, AUMID)).toEqual(
      Uint8Array.from([3, 0, 0, 0, 0x4a, 0x2b, 0x1c, 0]),
    )
    expect(parseRegBinary(output, `${AUMID}.Beta`)).toBeNull()
    expect(parseRegBinary('', AUMID)).toBeNull()
    expect(parseRegBinary(`    ${AUMID}    REG_BINARY    03zz`, AUMID)).toBeNull()
  })

  it('turns on by default the first time the PC has an account', async () => {
    const fake = fakeWindows()
    const item = windowsItem(fake, { enableByDefault: true })
    await item.applyDefault(hasAccount)
    expect(await item.status()).toBe('on')
  })

  it('tells a launch at login from the startup argument the launcher passes on', () => {
    const fake = fakeWindows()
    expect(wasOpenedAtLogin('win32', fake, [APP_EXE, OPENED_AT_LOGIN_ARG])).toBe(true)
    expect(wasOpenedAtLogin('win32', fake, [APP_EXE])).toBe(false)
  })

  it('leaves macOS to say whether it opened the app at login', () => {
    const electron = {
      getLoginItemSettings: () => ({ wasOpenedAtLogin: true }) as Electron.LoginItemSettings,
    }
    expect(wasOpenedAtLogin('darwin', electron, ['Sia Storage'])).toBe(true)
  })
})

describe('relaunchArgs', () => {
  it('drops the login argument, so the app signed out of comes back as an ordinary launch', () => {
    expect(relaunchArgs(['Sia Storage.exe', OPENED_AT_LOGIN_ARG, '--other'])).toEqual(['--other'])
  })
})
