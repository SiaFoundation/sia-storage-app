/*
 * Squirrel.Windows, which installs and updates the Windows app.
 *
 * Setup.exe unpacks each version into its own folder, `app-<version>`, under
 * `%LOCALAPPDATA%\<package>`, beside Squirrel's `Update.exe`, and runs the
 * new version's executable once with `--squirrel-install` or
 * `--squirrel-updated`, before the user sees it. Uninstalling from Settings
 * runs it with `--squirrel-uninstall` and then deletes what it can of the
 * package folder. A process started with one of these does its part and
 * exits, and must never start the tray, the daemon or the provider.
 *
 * Before the uninstall run starts, Squirrel kills every process started from
 * the package folder: a copy of the app still running, and the daemon and the
 * provider under the bundled Bun. So no provider holds the File Explorer
 * folder, and the run has its own provider take it down. Files left at the
 * folder's name with no sync root registered would make the next install's
 * provider print `taken` and refuse the folder, and a sync root left
 * registered keeps a File Explorer entry no app serves. Squirrel waits at
 * most 10 seconds for the run, then deletes the package folder.
 *
 * Squirrel cannot delete its own `Update.exe`, which is the process running
 * the uninstall, and leaves it in the package folder with a copy and a
 * `.dead` marker. So the run starts, before any step that waits on another
 * program, a hidden command that removes the package folder, Electron's
 * settings folder and the library in the data directory 20 seconds later, by
 * when Squirrel has finished. Removing the library signs this PC out, and as
 * with signing out, a library a running CLI daemon holds is kept, and so is
 * one whose File Explorer folder the teardown did not get to. The
 * teardown keeps the File Explorer folder's files that had not uploaded, in a
 * `(not uploaded)` folder beside it, or in the folder itself when it could
 * not finish in time. The command also deletes the File Explorer folder if it
 * is empty by then. The teardown deletes it too, but Windows can refuse that
 * for a few seconds after the sync root is unregistered, and leaves it empty.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { log } from './log'

export type SquirrelEvent = 'install' | 'updated' | 'uninstall' | 'obsolete'

/** Where Squirrel installed this copy, or null for one it did not, such as a checkout. */
export type SquirrelInstall = {
  /** `%LOCALAPPDATA%\<package>`, which holds `Update.exe` and every version folder. */
  root: string
  updateExe: string
  /** The app's executable's file name, which Squirrel's shortcuts name. */
  exeName: string
  /**
   * Squirrel's launcher at the root, named as the app's executable, which
   * starts the newest installed version. The Start menu shortcut runs it.
   */
  launcher: string
}

export function squirrelInstall(
  execPath: string,
  exists: (path: string) => boolean = existsSync,
): SquirrelInstall | null {
  const versionDir = dirname(execPath)
  if (!/^app-\d/.test(basename(versionDir))) return null
  const root = dirname(versionDir)
  const updateExe = join(root, 'Update.exe')
  if (!exists(updateExe)) return null
  return { root, updateExe, exeName: basename(execPath), launcher: join(root, basename(execPath)) }
}

/** The event Squirrel started this process for, its first argument, with the version after it. */
export function squirrelEvent(argv: readonly string[]): SquirrelEvent | null {
  const match = /^--squirrel-(install|updated|uninstall|obsolete)$/.exec(argv[1] ?? '')
  return match ? (match[1] as SquirrelEvent) : null
}

export type SquirrelSteps = {
  /** Runs `Update.exe` with these arguments and resolves once it exits. */
  update(args: string[]): Promise<void>
  removeLoginItem(): void
  /** Has the provider take the File Explorer folder down. */
  removeFolder(): Promise<'done' | 'pending' | 'failed'>
  /** Starts what removes the package folder after Squirrel exits, and waits only for it to start. */
  removePackageLater(): Promise<void>
}

/**
 * Does what Squirrel ran this process for. The shortcut goes in the Start
 * menu only, and Squirrel gives it the app's AppUserModelID, which the app
 * sets for itself so its notifications are attributed to that shortcut.
 */
export async function runSquirrelEvent(
  event: SquirrelEvent,
  install: SquirrelInstall,
  steps: SquirrelSteps,
): Promise<void> {
  const shortcut = [`--createShortcut=${install.exeName}`, '--shortcut-locations=StartMenu']
  if (event === 'install' || event === 'updated') {
    await steps.update(shortcut)
    return
  }
  if (event !== 'uninstall') return
  // The Run entry starts Squirrel's launcher, which the uninstall deletes, so
  // left behind it would be a login item Settings lists and Windows cannot
  // start. A registry write, so it goes first.
  steps.removeLoginItem()
  // Started next, since it waits out the rest of the run anyway, and one
  // started last would not start at all if the steps before it ran past
  // Squirrel's 10 seconds. The two programs run alongside the teardown,
  // whose time limit is what is left of those 10 seconds when it starts, so
  // a slow PowerShell start does not cut it short.
  const later = steps.removePackageLater()
  const shortcutRemoved = steps.update([`--removeShortcut=${install.exeName}`])
  const removed = await steps.removeFolder()
  await Promise.all([later, shortcutRemoved])
  log.info('squirrel', 'uninstalled', { folder: removed })
}

/**
 * A PowerShell single-quoted string. PowerShell ends one at a typographic
 * single quote as well as at `'`, and a profile folder can carry either, so
 * each is doubled.
 */
export function psQuoted(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, (quote) => quote + quote)}'`
}

/**
 * How long the command `removePackageLaterScript` starts waits before
 * deleting: Squirrel's 10 seconds for the uninstall run, then its own
 * deletion, which takes a few seconds for the app's files.
 */
const REMOVE_PACKAGE_AFTER_S = 20

/**
 * The record the provider writes in the File Explorer folder before its
 * teardown deletes anything, `TEARDOWN_RECORD` in the provider's `folder.ts`.
 */
export const FOLDER_TEARDOWN_RECORD = '.sia-storage-teardown'

/**
 * PowerShell that exits 0 when the library can go by the rules sign-out
 * wipes it by. No live process may hold its `daemon.lock`, which holds its
 * owner's pid, and an unreadable or missing lock counts as free. A CLI
 * daemon a terminal starts during the wait is caught here, where a check
 * made when the uninstall began would miss it. And the File Explorer folder
 * must be gone or hold the provider's teardown record, since a folder still
 * served with no record, from a teardown that ran out of time, would be
 * served again by the next install against a new library and send its
 * downloaded files as saves.
 */
function libraryFreeScript(library: string, folder: string): string {
  return [
    `try { $owner = [int](Get-Content -LiteralPath ${psQuoted(`${library}\\daemon.lock`)} -Raw -ErrorAction Stop).Trim() } catch { $owner = 0 }`,
    'if ($owner -and (Get-Process -Id $owner -ErrorAction SilentlyContinue)) { exit 1 }',
    `if ((Test-Path -LiteralPath ${psQuoted(folder)}) -and -not (Test-Path -LiteralPath ${psQuoted(`${folder}\\${FOLDER_TEARDOWN_RECORD}`)})) { exit 1 }`,
    'exit 0',
  ].join('\n')
}

export type LaterRemovals = {
  /** Deleted with everything in them. */
  alsoRemove?: string[]
  /** Deleted only if empty. */
  removeIfEmpty?: string[]
  /**
   * Deleted with everything in it, unless a live daemon holds its lock by
   * then or the File Explorer folder `folder` is still there with no
   * teardown record.
   */
  library?: { path: string; folder: string }
}

/**
 * PowerShell that has WMI start a hidden command which waits, then deletes
 * the package folder `root` and the folders `removals` names, if Squirrel's
 * `.dead` marker says the package was uninstalled. Electron's settings folder
 * is one of those, and this process holds files in it until it exits. A
 * command spawned from here, even detached, joins any job object the
 * uninstall runs in, and a job that kills its processes when it closes ends
 * the command as soon as Squirrel exits. WMI creates it outside this
 * process's job and tree. `ping` is the wait, since `timeout` refuses to run
 * without a console. The lock check is PowerShell passed as base64, which
 * holds no character cmd treats specially, and PowerShell failing to start
 * keeps the library.
 */
export function removePackageLaterScript(
  root: string,
  removals: LaterRemovals = {},
): string | null {
  const trim = (path: string) => path.replace(/[\\/]+$/, '')
  const folder = trim(root)
  const { alsoRemove = [], removeIfEmpty = [] } = removals
  const library = removals.library
    ? { path: trim(removals.library.path), folder: trim(removals.library.folder) }
    : null
  // cmd expands `%NAME%` inside quotes too, so a profile folder with a `%`
  // in its name could have `rd` delete some other folder. Squirrel's leftovers
  // stay behind instead.
  const paths = [
    folder,
    ...alsoRemove,
    ...removeIfEmpty,
    ...(library ? [library.path, library.folder] : []),
  ]
  if (paths.some((path) => path.includes('%'))) return null
  const check = (script: string) =>
    `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`
  // `rd` without `/s` deletes only an empty folder. Those go before the
  // library's check, which an empty File Explorer folder would otherwise fail.
  const steps = [
    ...[folder, ...alsoRemove.map(trim)].map((path) => `rd /s /q "${path}"`),
    ...removeIfEmpty.map((path) => `rd "${trim(path)}"`),
    ...(library
      ? [
          `(${check(libraryFreeScript(library.path, library.folder))} && rd /s /q "${library.path}")`,
        ]
      : []),
  ].join(' & ')
  const command = `cmd.exe /d /c ping -n ${REMOVE_PACKAGE_AFTER_S + 1} 127.0.0.1 >nul & if exist "${folder}\\.dead" (${steps})`
  return [
    '$hidden = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
    `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuoted(command)}; ProcessStartupInformation = $hidden } | Out-Null`,
  ].join('\n')
}

/** Runs a program and resolves when it exits, whatever its exit code. */
export function runToExit(command: string, args: string[]): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore' })
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })
}
