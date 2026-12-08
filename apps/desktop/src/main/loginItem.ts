/*
 * Opening the app at login.
 *
 * Quitting hides the Finder folder and stops the daemon this app started, and
 * macOS quits every app when it restarts, so after a restart the folder is
 * missing and nothing syncs until someone opens the app. As a login item the
 * app comes back on its own, and its startup brings both back.
 *
 * Electron's login item settings register the app bundle itself with
 * SMAppService on macOS 13 and later. The system owns the setting: it lists the
 * app under System Settings > General > Login Items, where the user can remove
 * it, so every read here asks the system rather than remembering an answer.
 *
 * Beta and shipping builds turn it on the first time they have an account. A
 * file in the app's support directory records that the choice has been made,
 * by that default or by the user, so the default never undoes a user's "off".
 * That directory belongs to the bundle, which keeps the four build contexts'
 * choices apart, and sign-out wipes only the library, so the choice and the
 * login item outlast signing out and back in.
 *
 * On Windows the setting is a Run registry entry, which Windows lists under
 * Settings > Apps > Startup. Electron reports no `status` there, so
 * `windowsStatus` makes one from whether the entry exists, as Electron
 * reports it, and the value Settings keeps for the entry, read from the
 * registry, since Electron misreads a missing one. Nor does Electron say
 * whether a launch came from that entry, so the entry starts the app with
 * `OPENED_AT_LOGIN_ARG`. An installed app's entry starts Squirrel's launcher
 * rather than the app, because each version is installed in its own folder
 * and `process.execPath` moves with every update.
 */

import { execFile } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { log } from './log'

/** What the status window shows. `needs-approval` is a login item the user turned off in the system's settings. */
export type LoginItemStatus = 'on' | 'off' | 'needs-approval'

/** Electron's `getLoginItemSettings().status` on macOS. */
export type SystemStatus = 'not-registered' | 'enabled' | 'requires-approval' | 'not-found'

/** What the Windows Run entry passes the app, so a launch at login can tell itself apart. */
export const OPENED_AT_LOGIN_ARG = '--opened-at-login'

type ElectronLoginItems = Pick<Electron.App, 'getLoginItemSettings' | 'setLoginItemSettings'>

export type LoginItemSystem = {
  status(): Promise<SystemStatus>
  /** Registers or unregisters. Electron reports no result, so the caller reads `status` after. */
  set(on: boolean): void
  /** Opens the system's settings at its list of login items. */
  openSettings(): void
}

export type LoginItem = {
  status(): Promise<LoginItemStatus>
  set(on: boolean): Promise<LoginItemStatus>
  /**
   * Turns the login item on once, for a build that defaults to it, when this
   * Mac has an account. `hasAccount` is a daemon round trip, so it is asked
   * only while the default is still to apply.
   */
  applyDefault(hasAccount: () => Promise<boolean>): Promise<void>
}

/**
 * `not-found` reads as off: the system has no registration to report, and
 * turning the switch on is how to make one.
 */
export function toLoginItemStatus(status: SystemStatus): LoginItemStatus {
  if (status === 'enabled') return 'on'
  if (status === 'requires-approval') return 'needs-approval'
  return 'off'
}

/**
 * What the Run entry starts and the value it is written under, which names
 * its value under `StartupApproved\Run` too. Electron reads the entry back by
 * the app's AppUserModelID whatever name it was written under, so the name is
 * that id.
 */
export type WindowsLaunch = { path: string; args: string[]; name: string }

/**
 * The Run entry for an app started by `launcher`. Under Squirrel that is the
 * launcher at the top of the install, `%LOCALAPPDATA%\<package>\<exe>`,
 * which stays where it is across updates and starts the newest installed
 * version with the arguments it was given. Settings > Apps > Startup lists
 * the entry under the launcher's description, which Squirrel copies from the
 * app. Anywhere else it is the executable itself.
 */
export function windowsLaunch(launcher: string, appUserModelId: string): WindowsLaunch {
  return { path: launcher, args: [OPENED_AT_LOGIN_ARG], name: appUserModelId }
}

/**
 * Settings and Task Manager record a user's choice for a Run entry as a
 * binary value under `StartupApproved\Run`, whose first byte is even while
 * the entry is on (02) and odd once it is turned off (03). Nothing writes it
 * until someone switches the entry there, and Windows runs an entry with no
 * value, so a missing one is on. Electron's `executableWillLaunchAtLogin`
 * reads a missing value as off, which would show a login item just turned on
 * as needing approval.
 */
export function windowsStatus(openAtLogin: boolean, approval: Uint8Array | null): SystemStatus {
  if (!openAtLogin) return 'not-registered'
  return approval && approval.length > 0 && approval[0]! % 2 === 1 ? 'requires-approval' : 'enabled'
}

const STARTUP_APPROVED =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'

/** The bytes of a `REG_BINARY` value as `reg query` prints it, or null when it prints none. */
export function parseRegBinary(output: string, name: string): Uint8Array | null {
  for (const line of output.split(/\r?\n/)) {
    const at = line.indexOf('REG_BINARY')
    if (at === -1 || line.slice(0, at).trim() !== name) continue
    const hex = line.slice(at + 'REG_BINARY'.length).trim()
    if (!/^([0-9a-f]{2})*$/i.test(hex)) return null
    return Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16))
  }
  return null
}

/**
 * The entry's `StartupApproved\Run` value. Node has no registry API, so it
 * asks `reg.exe`, which exits 1 for a value that does not exist.
 */
export async function readStartupApproval(name: string): Promise<Uint8Array | null> {
  try {
    const { stdout } = await promisify(execFile)('reg', ['query', STARTUP_APPROVED, '/v', name], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    })
    return parseRegBinary(stdout, name)
  } catch {
    return null
  }
}

/**
 * Electron's login item calls for this platform. On Windows each passes the
 * entry's program and arguments, because Electron matches the Run entry on
 * both. Setting it names the entry, and also clears a turn-off made in
 * Settings, since Electron's `enabled` option defaults to true. Windows needs
 * `windows`, since Electron reports no `status` there.
 */
export function electronLoginItemSystem(
  platform: NodeJS.Platform,
  electron: ElectronLoginItems,
  openSettings: () => void,
  windows?: { launch: WindowsLaunch; readApproval: (name: string) => Promise<Uint8Array | null> },
): LoginItemSystem {
  if (platform === 'win32') {
    if (!windows) throw new Error('The login item on Windows needs its Run entry')
    const { launch, readApproval } = windows
    const match = { path: launch.path, args: launch.args }
    return {
      status: async () =>
        windowsStatus(
          electron.getLoginItemSettings(match).openAtLogin,
          await readApproval(launch.name),
        ),
      set: (on) => electron.setLoginItemSettings({ openAtLogin: on, ...match, name: launch.name }),
      openSettings,
    }
  }
  return {
    status: async () => electron.getLoginItemSettings().status,
    set: (on) => electron.setLoginItemSettings({ openAtLogin: on }),
    openSettings,
  }
}

/**
 * Whether the system started this launch as a login item. macOS says so
 * through Electron, from the launch event. On Windows it is the startup
 * argument the Run entry passes.
 */
export function wasOpenedAtLogin(
  platform: NodeJS.Platform,
  electron: Pick<Electron.App, 'getLoginItemSettings'>,
  argv: readonly string[],
): boolean {
  if (platform === 'win32') return argv.includes(OPENED_AT_LOGIN_ARG)
  return electron.getLoginItemSettings().wasOpenedAtLogin
}

/**
 * The arguments for `app.relaunch`. Electron reuses this launch's by default,
 * and a sign-out from a session Windows started at login would then come back
 * as a login launch, which opens no sign-in window.
 */
export function relaunchArgs(argv: readonly string[]): string[] {
  return argv.slice(1).filter((arg) => arg !== OPENED_AT_LOGIN_ARG)
}

/** dev and test builds launching at every login would get in the way of whoever is building them. */
export function enabledByDefault(variant: string): boolean {
  return variant === 'prod' || variant === 'beta'
}

export function createLoginItem(opts: {
  system: LoginItemSystem
  /** Whether `applyDefault` turns it on, from `enabledByDefault`. */
  enableByDefault: boolean
  /** Where the record of a made choice lives. */
  choiceFile: string
}): LoginItem {
  const { system, choiceFile } = opts
  const read = async () => toLoginItemStatus(await system.status())

  const recordChoice = () => {
    try {
      writeFileSync(choiceFile, '{"chosen":true}\n')
    } catch (e) {
      // Logged rather than thrown, because the switch has already moved. Left
      // unsaved, the default turns the login item back on at a later launch.
      log.error('login_item', 'choice_not_saved', { path: choiceFile, error: e as Error })
    }
  }

  return {
    status: read,

    async set(on) {
      system.set(on)
      recordChoice()
      const status = await read()
      // macOS keeps a login item the user turned off in System Settings off
      // until it is allowed there, so that is where the switch sends them.
      if (on && status === 'needs-approval') system.openSettings()
      log.info('login_item', 'set', { requested: on, status })
      return status
    },

    async applyDefault(hasAccount) {
      if (!opts.enableByDefault || existsSync(choiceFile)) return
      // Checked again after the daemon answers, so a switch turned off while
      // waiting on it is not turned back on.
      if (!(await hasAccount()) || existsSync(choiceFile)) return
      const current = await read()
      // And after the status read, which on Windows waits on reg.exe.
      if (existsSync(choiceFile)) return
      if (current === 'off') system.set(true)
      recordChoice()
      log.info('login_item', 'default_applied', { status: await read() })
    },
  }
}
