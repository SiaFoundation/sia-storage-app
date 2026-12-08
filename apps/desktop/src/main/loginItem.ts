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
 * Settings > Apps > Startup. Electron reports no `status` there, only whether
 * the entry exists and whether Windows will run it, so `windowsStatus` reads
 * those as the macOS statuses. Nor does Electron say whether a launch came
 * from that entry, so the entry starts the app with `OPENED_AT_LOGIN_ARG`.
 */

import { existsSync, writeFileSync } from 'node:fs'
import { log } from './log'

/** What the status window shows. `needs-approval` is a login item the user turned off in the system's settings. */
export type LoginItemStatus = 'on' | 'off' | 'needs-approval'

/** Electron's `getLoginItemSettings().status` on macOS. */
export type SystemStatus = 'not-registered' | 'enabled' | 'requires-approval' | 'not-found'

/** What the Windows Run entry passes the app, so a launch at login can tell itself apart. */
export const OPENED_AT_LOGIN_ARG = '--opened-at-login'

type ElectronLoginItems = Pick<Electron.App, 'getLoginItemSettings' | 'setLoginItemSettings'>

export type LoginItemSystem = {
  status(): SystemStatus
  /** Registers or unregisters. Electron reports no result, so the caller reads `status` after. */
  set(on: boolean): void
  /** Opens the system's settings at its list of login items. */
  openSettings(): void
}

export type LoginItem = {
  status(): LoginItemStatus
  set(on: boolean): LoginItemStatus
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
 * Windows keeps an entry the user turned off in Settings > Apps > Startup and
 * marks it as not to run, which is what `requires-approval` means on macOS.
 * `openAtLogin` is true only for an entry with the arguments asked about, and
 * `executableWillLaunchAtLogin` for an enabled entry with any arguments.
 */
export function windowsStatus(
  settings: Pick<Electron.LoginItemSettings, 'openAtLogin' | 'executableWillLaunchAtLogin'>,
): SystemStatus {
  if (!settings.openAtLogin) return 'not-registered'
  return settings.executableWillLaunchAtLogin ? 'enabled' : 'requires-approval'
}

/**
 * Electron's login item calls for this platform. On Windows each passes the
 * startup argument, because Electron matches the Run entry on its arguments as
 * well as its path. Setting it also clears a turn-off made in Settings, since
 * Electron's `enabled` option defaults to true.
 */
export function electronLoginItemSystem(
  platform: NodeJS.Platform,
  electron: ElectronLoginItems,
  openSettings: () => void,
): LoginItemSystem {
  if (platform === 'win32') {
    const args = [OPENED_AT_LOGIN_ARG]
    return {
      status: () => windowsStatus(electron.getLoginItemSettings({ args })),
      set: (on) => electron.setLoginItemSettings({ openAtLogin: on, args }),
      openSettings,
    }
  }
  return {
    status: () => electron.getLoginItemSettings().status,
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
  const read = () => toLoginItemStatus(system.status())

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

    set(on) {
      system.set(on)
      recordChoice()
      const status = read()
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
      if (read() === 'off') system.set(true)
      recordChoice()
      log.info('login_item', 'default_applied', { status: read() })
    },
  }
}
