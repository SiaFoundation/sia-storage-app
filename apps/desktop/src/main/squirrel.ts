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
 * one whose File Explorer folder the teardown did not get to. The teardown
 * keeps the File Explorer folder's files that had not uploaded, in a
 * `(not uploaded)` folder beside it, or in the folder itself when the
 * teardown does not finish, as when a program holds one of its files open or
 * the copy described below is ended. The command also deletes the
 * File Explorer folder if it is empty by then. The teardown deletes it too,
 * but Windows can refuse that for a few seconds after the sync root is
 * unregistered, and leaves it empty.
 *
 * The teardown deletes the library's files one by one, so for a large
 * library it outlasts the run, and cut short it leaves the folder registered
 * with nothing serving it, its files listed but failing to open. So the run
 * also copies the runtime and the provider into the temporary folder,
 * outside the package folder Squirrel deletes, and the command runs the
 * provider's `remove` from that copy before anything else, for as long as it
 * keeps printing progress. The teardown goes on from the record it left in
 * the folder, and finds nothing to do when the run finished it. Installing
 * again removes `.dead`, so the copy is ended as soon as the marker goes, and
 * the command checks for it again after the copy, since the new install
 * would otherwise lose its new package folder and settings.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, rm } from 'node:fs/promises'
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
  /** Copies the runtime and the provider to where `removePackageLater`'s command runs them from. */
  copyRemover(): Promise<void>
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
  attempt('remove_login_item', () => steps.removeLoginItem())
  // Started next, since it waits out the rest of the run anyway, and one
  // started last would not start at all if the steps before it ran past
  // Squirrel's 10 seconds. The other steps run alongside the teardown,
  // whose time limit is what is left of those 10 seconds when it starts, so
  // a slow PowerShell start does not cut it short.
  const later = settle('remove_package_later', steps.removePackageLater)
  const copied = settle('copy_remover', steps.copyRemover)
  const shortcutRemoved = settle('remove_shortcut', () =>
    steps.update([`--removeShortcut=${install.exeName}`]),
  )
  // Waits for every step, failed ones included, since the copy and the
  // Update.exe removing the shortcut end with this process.
  const removed = await settle('remove_folder', steps.removeFolder)
  await Promise.all([later, copied, shortcutRemoved])
  log.info('squirrel', 'uninstalled', { folder: removed ?? 'failed' })
}

/** Runs a step, logging a failure instead of throwing it, so the steps after it still run. */
function attempt(step: string, run: () => void): void {
  try {
    run()
  } catch (e) {
    log.error('squirrel', 'step_failed', { step, error: e as Error })
  }
}

/** `attempt` for a step that resolves, which resolves to its result, or undefined when it failed. */
async function settle<T>(step: string, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run()
  } catch (e) {
    log.error('squirrel', 'step_failed', { step, error: e as Error })
    return undefined
  }
}

/**
 * Copies the runtime and the provider's script into `dir`, with the C shim
 * the provider compiles when it connects, which sits beside the script. The
 * script goes last, since the later command runs the copy only once the
 * script is there, and a run Squirrel kills mid-copy can leave the runtime
 * cut short.
 */
export async function copyRemover(
  runtime: string,
  script: string,
  dir: string,
  fs = { rm, mkdir, copyFile },
): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true })
  await fs.mkdir(dir, { recursive: true })
  for (const file of [runtime, join(dirname(script), 'shim.c'), script]) {
    await fs.copyFile(file, join(dir, basename(file)))
  }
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

/** A path without the separators it ends in. */
const trim = (path: string) => path.replace(/[\\/]+$/, '')

/**
 * How long the copied provider's `remove` may go without printing a line
 * before it is ended, as `REMOVE_TIMEOUT_MS` in `platform/win32.ts`. Its
 * PowerShell calls have no limit of their own, and one that never returns
 * would otherwise keep the command from deleting anything. A limit on the
 * whole run would end a large library's teardown partway, and with the app
 * uninstalled nothing resumes it, so the provider's `removing` lines, printed
 * before each PowerShell call and every 100 items, keep it going.
 */
const REMOVER_QUIET_MS = 120_000

type Remover = NonNullable<LaterRemovals['remover']>

/**
 * PowerShell that runs the copied provider's `remove` and ends it with
 * everything it started once it has printed nothing for `REMOVER_QUIET_MS`,
 * or as soon as Squirrel's `.dead` marker in `root` is gone. Installing again
 * removes the marker, and the new install's provider registers the File
 * Explorer folder under the same mount id, which this teardown would
 * otherwise unregister when it reaches its end. The provider's lines go to a
 * file in the copy, read each second for growth. It logs to the data
 * directory `SIA_DATA_DIR` names, but its stderr goes nowhere, so an error
 * thrown before its logger starts leaves no trace.
 */
function removerScript(remover: Remover, root: string): string {
  const args = `"${remover.script}" remove "${trim(remover.folder)}" "${remover.mountId}"`
  const out = psQuoted(`${trim(remover.dir)}\\remove.out`)
  return [
    `if (-not (Test-Path -LiteralPath ${psQuoted(remover.script)})) { exit 0 }`,
    `$env:SIA_DATA_DIR = ${psQuoted(trim(remover.dataDir))}`,
    `$p = Start-Process -FilePath ${psQuoted(remover.runtime)} -ArgumentList ${psQuoted(args)} -WindowStyle Hidden -RedirectStandardOutput ${out} -PassThru`,
    '$size = -1',
    '$quiet = [Diagnostics.Stopwatch]::StartNew()',
    'while (-not $p.WaitForExit(1000)) {',
    `  if (-not (Test-Path -LiteralPath ${psQuoted(`${root}\\.dead`)})) { break }`,
    `  $now = (Get-Item -LiteralPath ${out} -ErrorAction SilentlyContinue).Length`,
    `  if ($now -ne $size) { $size = $now; $quiet.Restart() } elseif ($quiet.ElapsedMilliseconds -ge ${REMOVER_QUIET_MS}) { break }`,
    '}',
    'if (-not $p.HasExited) { taskkill.exe /t /f /pid $p.Id | Out-Null }',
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
  /**
   * The provider's `remove`, run from the copy in `dir` before the command
   * deletes anything else, and the copy deleted at the end. `script` is
   * copied last, so a run Squirrel kills before the copy reaches it leaves
   * the command nothing to run.
   */
  remover?: {
    dir: string
    runtime: string
    script: string
    folder: string
    mountId: string
    dataDir: string
  }
}

/**
 * PowerShell that has WMI start a hidden command which waits, then, if
 * Squirrel's `.dead` marker says the package was uninstalled, runs the copied
 * provider `removals.remover` names and deletes the package folder `root` and
 * the folders `removals` names, Electron's settings folder among them, which
 * this process holds files in until it exits. It deletes the remover's copy
 * either way. A command spawned from here, even detached, joins any
 * job object the uninstall runs in, and a job that kills its processes when
 * it closes ends the command as soon as Squirrel exits. WMI creates it
 * outside this process's job and tree. `ping` is the wait, since `timeout`
 * refuses to run without a console. The lock check is PowerShell passed as
 * base64, which holds no character cmd treats specially, and PowerShell
 * failing to start keeps the library.
 */
export function removePackageLaterScript(
  root: string,
  removals: LaterRemovals = {},
): string | null {
  const folder = trim(root)
  const { alsoRemove = [], removeIfEmpty = [] } = removals
  const library = removals.library
    ? { path: trim(removals.library.path), folder: trim(removals.library.folder) }
    : null
  const remover = removals.remover
  // cmd expands `%NAME%` inside quotes too, so a profile folder with a `%`
  // in its name could have `rd` delete some other folder. Squirrel's leftovers
  // stay behind instead.
  const paths = [
    folder,
    ...alsoRemove,
    ...removeIfEmpty,
    ...(library ? [library.path, library.folder] : []),
    ...(remover
      ? [
          remover.dir,
          remover.runtime,
          remover.script,
          remover.folder,
          remover.dataDir,
          remover.mountId,
        ]
      : []),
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
  // Outside the `.dead` check, since the copy is the app's whether or not the
  // uninstall finished. Windows can refuse to delete the runtime for a few
  // seconds after the provider exits, hence 10 tries 2 seconds apart.
  const copyRemoved = remover
    ? ` & (for /l %i in (1,1,10) do if exist "${trim(remover.dir)}" (rd /s /q "${trim(remover.dir)}" 2>nul & if exist "${trim(remover.dir)}" ping -n 3 127.0.0.1 >nul))`
    : ''
  // Each `if` sits in parentheses of its own, because cmd takes everything
  // after `if ... (...)` on the line, `&` included, as part of that `if`, so a
  // missing `.dead` would also skip the steps after it.
  const ifDead = (body: string) => `(if exist "${folder}\\.dead" (${body}))`
  const removed = remover ? `${ifDead(check(removerScript(remover, folder)))} & ` : ''
  const command = `cmd.exe /d /c ping -n ${REMOVE_PACKAGE_AFTER_S + 1} 127.0.0.1 >nul & ${removed}${ifDead(steps)}${copyRemoved}`
  return [
    '$hidden = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
    `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuoted(command)}; ProcessStartupInformation = $hidden } | Out-Null`,
  ].join('\n')
}

/** Runs a program and resolves when it exits, whatever its exit code. */
export function runToExit(
  command: string,
  args: string[],
  options: { detached?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore', ...options })
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })
}

/**
 * Node, run by the app's own executable, that runs the program and arguments
 * `SIA_HANDOFF` lists as JSON, hidden, and exits when it does.
 */
const HANDOFF =
  "const [p,...a]=JSON.parse(process.env.SIA_HANDOFF);const c=require('child_process').spawn(p,a,{windowsHide:true,stdio:'ignore'});c.on('exit',(n)=>process.exit(n??1));c.on('error',()=>process.exit(1))"

/**
 * Runs `argv` from a second, detached instance of this process's executable
 * running as Node, and resolves when that instance exits.
 *
 * Node puts the programs it starts in a job that ends them when this process
 * exits, and Squirrel kills the uninstall run 10 seconds in, so on a slow PC
 * the PowerShell asking WMI to start the later command was ended with
 * nothing started. A detached program is outside Node's job and outlives
 * the kill, and the programs it starts live as long as it does. Squirrel
 * stops the package's programs by path only once, before the run starts,
 * and at 10 seconds kills the run's process alone, so the instance runs
 * from the package folder safely. PowerShell cannot be the detached program
 * itself, since Node starts a detached program with no console and
 * PowerShell exits at once without one, and started through cmd.exe it gets
 * a console window of its own. The app's executable is a windowed program,
 * so it has no console to show. This needs Electron's RunAsNode fuse left
 * on, as the build leaves it. With it off, the instance would start as the
 * whole app, tray and daemon included.
 */
export function runOutlivingRun(argv: string[]): Promise<void> {
  return runToExit(process.execPath, ['-e', HANDOFF], {
    detached: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SIA_HANDOFF: JSON.stringify(argv) },
  })
}
