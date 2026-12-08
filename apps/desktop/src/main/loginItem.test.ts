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
  relaunchArgs,
  wasOpenedAtLogin,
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
    status: () => fake.current,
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
  it('reads not-found as off and requires-approval as needing approval', () => {
    const system = fakeSystem('not-found')
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    expect(item.status()).toBe('off')
    system.current = 'requires-approval'
    expect(item.status()).toBe('needs-approval')
    system.current = 'enabled'
    expect(item.status()).toBe('on')
  })
})

describe('applyDefault', () => {
  it('turns the login item on the first time the Mac has an account', async () => {
    const system = fakeSystem()
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    await item.applyDefault(hasAccount)
    expect(system.sets).toEqual([true])
    expect(item.status()).toBe('on')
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
    item.set(false)
    await item.applyDefault(hasAccount)
    expect(system.sets).toEqual([false])
    expect(item.status()).toBe('off')
  })

  it('leaves the switch off when the user turns it off while the account check is pending', async () => {
    const system = fakeSystem()
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    const account = Promise.withResolvers<boolean>()
    const applying = item.applyDefault(() => account.promise)
    item.set(false)
    account.resolve(true)
    await applying
    expect(system.sets).toEqual([false])
    expect(item.status()).toBe('off')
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
  it('answers with the status the system reports after the change', () => {
    const system = fakeSystem()
    system.onSet = () => 'not-found'
    const item = createLoginItem({ system, enableByDefault: false, choiceFile })
    expect(item.set(true)).toBe('off')
  })

  it('opens System Settings when turning on a login item the user turned off there', () => {
    const system = fakeSystem('requires-approval')
    system.onSet = () => 'requires-approval'
    const item = createLoginItem({ system, enableByDefault: false, choiceFile })
    expect(item.set(true)).toBe('needs-approval')
    expect(system.settingsOpened).toBe(1)
  })
})

/**
 * Electron's calls on Windows, against a stand-in for the Run registry entry
 * that answers `openAtLogin` only when asked with the arguments it was set
 * with, as Electron does.
 */
function fakeWindowsElectron() {
  const fake = {
    entry: null as { args: string[] } | null,
    /** Set when the user turned the entry off in Settings > Apps > Startup. */
    turnedOff: false,
    getLoginItemSettings: (options?: { args?: string[] }) => {
      const args = options?.args ?? []
      return {
        openAtLogin: fake.entry !== null && fake.entry.args.join(' ') === args.join(' '),
        executableWillLaunchAtLogin: fake.entry !== null && !fake.turnedOff,
      } as Electron.LoginItemSettings
    },
    setLoginItemSettings: (settings: Electron.Settings) => {
      fake.entry = settings.openAtLogin ? { args: settings.args ?? [] } : null
      // Electron's `enabled` defaults to true, which approves the entry again.
      if (settings.openAtLogin && settings.enabled !== false) fake.turnedOff = false
    },
  }
  return fake
}

describe('the login item on Windows', () => {
  it('registers with the startup argument and reads back on, then off', () => {
    const electron = fakeWindowsElectron()
    const system = electronLoginItemSystem('win32', electron, () => {})
    const item = createLoginItem({ system, enableByDefault: false, choiceFile })
    expect(item.status()).toBe('off')

    expect(item.set(true)).toBe('on')
    expect(electron.entry).toEqual({ args: [OPENED_AT_LOGIN_ARG] })

    expect(item.set(false)).toBe('off')
    expect(electron.entry).toBeNull()
  })

  it('reads an entry turned off in Settings as needing approval, and the switch turns it back on', () => {
    const electron = fakeWindowsElectron()
    electron.entry = { args: [OPENED_AT_LOGIN_ARG] }
    electron.turnedOff = true
    let settingsOpened = 0
    const system = electronLoginItemSystem('win32', electron, () => settingsOpened++)
    const item = createLoginItem({ system, enableByDefault: false, choiceFile })
    expect(item.status()).toBe('needs-approval')

    expect(item.set(true)).toBe('on')
    expect(settingsOpened).toBe(0)
  })

  it('turns on by default the first time the PC has an account', async () => {
    const electron = fakeWindowsElectron()
    const system = electronLoginItemSystem('win32', electron, () => {})
    const item = createLoginItem({ system, enableByDefault: true, choiceFile })
    await item.applyDefault(hasAccount)
    expect(item.status()).toBe('on')
  })

  it('tells a launch at login from the startup argument', () => {
    const electron = fakeWindowsElectron()
    expect(wasOpenedAtLogin('win32', electron, ['Sia Storage.exe', OPENED_AT_LOGIN_ARG])).toBe(true)
    expect(wasOpenedAtLogin('win32', electron, ['Sia Storage.exe'])).toBe(false)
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
