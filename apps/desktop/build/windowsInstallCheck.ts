/*
 * Installs a Windows release build on this PC the way a tester does, starts
 * it with no account, then uninstalls it, and fails if any of that does not
 * work. The release workflow runs it on the Setup.exe each Windows build
 * makes, on an x64 runner and on an ARM one, before the release's files are
 * attached.
 *
 * The faults it is for show only in an installed app. The app is x64 only
 * and runs emulated on ARM Windows, and the File Explorer folder's provider
 * compiles `shim.c` with the C compiler inside the shipped Bun every time it
 * starts. The compiler in Bun 1.3.14 cannot read ARM Windows' system
 * libraries, so a build shipping it installs and runs on an ARM PC with no
 * folder and no other sign of trouble. The build's own `check` would pass
 * it, since that runs on the x64 build machine, where the compiler works.
 *
 * In order, it:
 * 1. runs Setup.exe with `--silent`, which installs for this user under
 *    `%LOCALAPPDATA%` and does not start the app,
 * 2. runs the installed runtime's provider in its `check` mode, which only
 *    compiles `shim.c`, so a compiler failure is reported as itself,
 * 3. starts the installed app and waits until the app's, the daemon's and
 *    the provider's logs say the tray, the daemon and the folder are up,
 *    then 20 seconds later checks the folder is registered as a sync root
 *    and reads all three logs for errors,
 * 4. uninstalls through Squirrel's `Update.exe --uninstall`, as Settings
 *    does, waits for the install, the folder and the library to be gone,
 *    and checks that the folder's sync root is no longer registered.
 *
 * It imports only Node and Bun, because the release workflow's
 * `windows-check` job runs it on both runners with no packages installed.
 * The uninstall deletes the app's library, which signs the PC out, so it
 * refuses to run where the app is installed or its library or folder
 * already exists, as on a PC where the CLI keeps a library in `~/.sia`.
 *
 * With SIA_UNINSTALL_LEFTOVERS=report, what the uninstall leaves behind,
 * and any error its uninstall step logs, is reported as a warning and does
 * not fail the check.
 *
 * usage: bun build/windowsInstallCheck.ts <folder with Setup.exe and the package> <folder for logs>
 */

import { type SpawnSyncReturns, spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Setup.exe unpacks the whole app before it returns. */
const INSTALL_MS = 5 * 60_000
/**
 * The app starts the daemon, waits for it, then gives the provider 60
 * seconds to say it is ready before it logs the folder's state, once. The
 * provider goes on after that, and on ARM, where Windows PowerShell
 * registers the folder slowly, it can take longer.
 */
const START_MS = 3 * 60_000
/** How long the app runs once it is up, for errors in the provider's first pass to reach its log. */
const SETTLE_MS = 20_000
/**
 * The app's uninstall run deletes the install and the library 20 seconds
 * after it starts, and Squirrel gives that run at most 10 seconds.
 */
const UNINSTALL_MS = 90_000
/** Each PowerShell call here is one Windows Runtime query. */
const POWERSHELL_MS = 60_000

const LOGS = ['desktop.log', 'provider.log', 'daemon.log'] as const
type LogName = (typeof LOGS)[number]
type Logs = Record<LogName, string>

/** A line the app's logs must show once it is up, and what it means when they do. */
type Expectation = { log: LogName; pattern: RegExp; means: string }

export const UP: Expectation[] = [
  { log: 'desktop.log', pattern: /\[app\] tray_ready/, means: 'the app started its tray' },
  { log: 'daemon.log', pattern: /\[daemon\] started/, means: 'the bundled daemon started' },
  {
    log: 'provider.log',
    pattern: /\[provider\] serving/,
    means:
      'the provider compiled its shim, registered the folder and connected to it, and is starting its link to the daemon',
  },
  {
    log: 'desktop.log',
    // `starting` when the provider took longer than the 60 seconds the app
    // waits, which registering the folder can on an ARM runner. The provider
    // goes on, and its `serving` line and the sync root check say whether
    // it got there.
    pattern: /\[mount\] state state=(mounted|starting)/,
    means: 'the app recorded the folder as served or starting',
  },
  {
    log: 'desktop.log',
    pattern: /\[app\] subscribed/,
    means: 'the app finished starting up',
  },
]

/**
 * Lines after which waiting for the others is pointless. The app logs the
 * folder's state once, so `error` or `absent` there is final.
 */
const FATAL = [
  /\[app\] startup_failed/,
  /\[mount\] (folder_taken|provider_exited|unavailable)/,
  /\[mount\] state state=(?!mounted|starting)/,
  /\[provider\] folder_taken/,
]

/**
 * Errors that do not fail the check. The beta and shipping apps ask
 * GitHub's API for a newer release 60 seconds after they start, without a
 * token, and GitHub limits such calls by address, which a runner shares
 * with other jobs.
 */
const IGNORED_ERRORS = [/\[updates\] check_failed/]

/** The Squirrel package id, from the full package's file name `<id>-<version>-full.nupkg`. */
export function packageOf(nupkg: string): string {
  const match = /^(.+?)-\d+\.\d+\.\d+[^\\/]*-full\.nupkg$/.exec(nupkg)
  if (!match) throw new Error(`${nupkg} is not named as a Squirrel full package`)
  return match[1]!
}

/**
 * The installed app's data directory, from the bundle id packaging writes as
 * the name in its package.json, by the rule `dataDir` in `src/main/paths.ts`
 * follows: `.sia` for the shipping app, `.sia-<suffix>` for the others.
 */
export function dataDirFor(home: string, bundleId: string): string {
  const release = 'sia.storage.desktop'
  if (bundleId === release) return join(home, '.sia')
  const variant = bundleId.startsWith(`${release}.`) ? bundleId.slice(release.length + 1) : 'dev'
  return join(home, `.sia-${variant}`)
}

/**
 * Why this PC is not one to install on, or null. The shipping app shares
 * its library with the CLI, so a PC with no app installed can still have one.
 */
export function refusal(
  home: string,
  bundleId: string,
  displayName: string,
  exists: (path: string) => boolean,
): string | null {
  const dataDir = dataDirFor(home, bundleId)
  if (exists(dataDir)) return `${dataDir} exists, and uninstalling would delete it`
  const folder = join(home, displayName)
  if (exists(folder)) return `${folder} exists, and the app would take it as its folder`
  return null
}

/**
 * Reports the app's exit as a failure until the returned function is
 * called, which the check does before it uninstalls. An app that comes up
 * and then quits leaves its log lines and its sync root behind, so neither
 * shows it.
 */
export function reportEarlyExit(
  app: { once(event: 'exit', listener: (code: number | null) => void): unknown },
  fail: (message: string) => void,
): () => void {
  let watching = true
  app.once('exit', (code) => {
    if (watching) fail(`The app exited with ${code} before the uninstall`)
  })
  return () => {
    watching = false
  }
}

/** A text file inside the full package, where Squirrel keeps the app folder under `lib/net45`. */
function packaged(nupkg: string, path: string): string {
  // Windows' own tar reads zip files. The Git for Windows tar a bash step
  // finds first on PATH does not.
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  const result = spawnSync(tar, ['-xOf', nupkg, `lib/net45/${path}`], { windowsHide: true })
  if (result.status !== 0)
    throw new Error(`Could not read ${path} from ${nupkg}: ${output(result)}`)
  return result.stdout.toString()
}

/** The expectations the logs do not meet yet. */
export function unmet(logs: Logs): Expectation[] {
  return UP.filter((e) => !e.pattern.test(logs[e.log]))
}

/** The first line in any log that says waiting longer will not help, or null. */
export function fatalLine(logs: Logs): string | null {
  for (const log of LOGS) {
    for (const line of logs[log].split('\n')) {
      if (FATAL.some((p) => p.test(line))) return `${log}: ${line}`
    }
  }
  return null
}

/**
 * Every line logged at the error level, of which a fresh install with no
 * account should log none. The logger's timestamp is a date and a time
 * separated by a space.
 */
export function errorLines(logs: Logs): string[] {
  return LOGS.flatMap((log) =>
    logs[log]
      .split('\n')
      .filter((line) => /^\S+ \S+ ERROR /.test(line) && !IGNORED_ERRORS.some((p) => p.test(line)))
      .map((line) => `${log}: ${line}`),
  )
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(what: string, ms: number, probe: () => T | null): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const value = probe()
    if (value !== null) return value
    if (Date.now() > until) throw new Error(`${what} within ${ms / 1000} seconds`)
    await sleep(1000)
  }
}

function only(dir: string, pattern: RegExp): string {
  const found = readdirSync(dir).filter((name) => pattern.test(name))
  if (found.length !== 1) {
    throw new Error(`Expected one file matching ${pattern} in ${dir}, found ${found.length}`)
  }
  return found[0]!
}

function readLogs(dataDir: string): Logs {
  const read = (name: LogName) => {
    try {
      return readFileSync(join(dataDir, name), 'utf8')
    } catch {
      return ''
    }
  }
  return {
    'desktop.log': read('desktop.log'),
    'provider.log': read('provider.log'),
    'daemon.log': read('daemon.log'),
  }
}

function output(result: SpawnSyncReturns<Buffer>): string {
  return `${result.stdout?.toString() ?? ''}\n${result.stderr?.toString() ?? ''}`.trim()
}

/**
 * The ids of every sync root registered for this user. Windows names one
 * `SiaStorage!<the user's SID>!<mount id>`, as the provider's `syncRoot.ts`
 * registers it.
 */
function syncRoots(): string[] {
  const script = `
$ErrorActionPreference = 'Stop'
$manager = [Windows.Storage.Provider.StorageProviderSyncRootManager, Windows.Storage.Provider, ContentType = WindowsRuntime]
$manager::GetCurrentSyncRoots() | ForEach-Object { $_.Id }
`
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { windowsHide: true, timeout: POWERSHELL_MS },
  )
  if (result.status !== 0) throw new Error(`Could not list sync roots: ${output(result)}`)
  return result.stdout
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

const hasSyncRoot = (domainId: string) =>
  syncRoots().some((id) => id.startsWith('SiaStorage!') && id.endsWith(`!${domainId}`))

/** Copies what is there. The uninstall can delete the library while this runs. */
function copyLogs(dataDir: string, to: string): void {
  mkdirSync(to, { recursive: true })
  for (const name of LOGS) {
    try {
      cpSync(join(dataDir, name), join(to, name))
    } catch {}
  }
}

function printLogs(title: string, logs: Logs): void {
  for (const name of LOGS) {
    console.log(`::group::${title}: ${name}`)
    console.log(logs[name] || '(empty)')
    console.log('::endgroup::')
  }
}

export async function installCheck(artifacts: string, out: string): Promise<string[]> {
  const failures: string[] = []
  const fail = (message: string) => {
    failures.push(message)
    console.log(`::error::${message}`)
  }
  const passed = (message: string) => console.log(`ok: ${message}`)
  const leftover =
    process.env.SIA_UNINSTALL_LEFTOVERS === 'report'
      ? (message: string) => console.log(`::warning::${message}`)
      : fail

  const setup = join(artifacts, only(artifacts, /-setup\.exe$/))
  const nupkg = only(artifacts, /-full\.nupkg$/)
  const pkg = packageOf(nupkg)
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) throw new Error('LOCALAPPDATA is not set, so this is not Windows')
  const root = join(localAppData, pkg)
  if (existsSync(root)) {
    throw new Error(`${pkg} is already installed at ${root}, and this check would uninstall it`)
  }
  const bundled = JSON.parse(packaged(join(artifacts, nupkg), 'resources/app/package.json')) as {
    name: string
  }
  const bundledConfig = JSON.parse(
    packaged(join(artifacts, nupkg), 'resources/app/config.json'),
  ) as {
    displayName: string
  }
  const refused = refusal(homedir(), bundled.name, bundledConfig.displayName, existsSync)
  if (refused) throw new Error(`Not installing on this PC: ${refused}`)

  console.log(`Installing ${setup}`)
  const install = spawnSync(setup, ['--silent'], { timeout: INSTALL_MS })
  if (install.status !== 0) {
    try {
      mkdirSync(out, { recursive: true })
      cpSync(
        join(localAppData, 'SquirrelTemp', 'SquirrelSetup.log'),
        join(out, 'SquirrelSetup.log'),
      )
    } catch {}
    throw new Error(`Setup.exe exited with ${install.status}: ${output(install)}`)
  }
  /** Known once the install is read, and checked for removal by the uninstall. */
  let installed: { domainId: string; folder: string; dataDir: string } | null = null
  let stopWatchingApp = () => {}
  try {
    // Setup.exe leaves the launcher at the root, named as the app's
    // executable, beside Squirrel's Update.exe, and the app itself in
    // `app-<version>`.
    const { versionDir, exe } = await waitFor('Setup.exe installed no app', 60_000, () => {
      if (!existsSync(root)) return null
      const names = readdirSync(root)
      const version = names.find((name) => name.startsWith('app-'))
      const launcher = names.find((name) => name.endsWith('.exe') && name !== 'Update.exe')
      if (!version || !launcher || !existsSync(join(root, version, launcher))) return null
      return { versionDir: join(root, version), exe: launcher }
    })
    passed(`installed ${versionDir}`)

    const appDir = join(versionDir, 'resources', 'app')
    const config = JSON.parse(readFileSync(join(appDir, 'config.json'), 'utf8')) as {
      domainId: string
      displayName: string
      daemonRuntime: string
      provider: string
    }
    const bundleId = (
      JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as { name: string }
    ).name
    const dataDir = dataDirFor(homedir(), bundleId)
    const folder = join(homedir(), config.displayName)
    installed = { domainId: config.domainId, folder, dataDir }
    const runtime = join(versionDir, 'resources', config.daemonRuntime)
    const provider = join(versionDir, 'resources', config.provider)

    const check = spawnSync(runtime, [provider, 'check'], {
      env: { ...process.env, SIA_DATA_DIR: dataDir },
      timeout: 60_000,
      windowsHide: true,
    })
    if (check.status === 0) passed(`${config.daemonRuntime} compiled the provider's shim`)
    else fail(`${config.daemonRuntime} could not compile the provider's shim: ${output(check)}`)

    console.log(`Starting ${join(versionDir, exe)} with no account`)
    const app = spawn(join(versionDir, exe), [], { detached: true, stdio: 'ignore' })
    app.on('error', (e) => fail(`The app did not start: ${e.message}`)).unref()
    stopWatchingApp = reportEarlyExit(app, fail)
    // A timeout is reported below as the lines that never came.
    const up = await waitFor('The app did not come up', START_MS, () => {
      const logs = readLogs(dataDir)
      const fatal = fatalLine(logs)
      if (fatal) return { logs, fatal }
      return unmet(logs).length === 0 ? { logs, fatal: null } : null
    }).catch(() => ({ logs: readLogs(dataDir), fatal: null }))
    if (up.fatal) fail(`The app stopped coming up: ${up.fatal}`)
    const notSeen = up.fatal ? 'Not seen before that' : `Not seen within ${START_MS / 1000} seconds`
    for (const e of UP) {
      if (e.pattern.test(up.logs[e.log])) passed(e.means)
      else fail(`${notSeen}: ${e.means} (no line in ${e.log} matches ${e.pattern})`)
    }

    if (failures.length === 0) {
      await sleep(SETTLE_MS)
      try {
        if (hasSyncRoot(config.domainId)) passed(`${folder} is registered as a sync root`)
        else fail(`No sync root is registered for ${config.domainId}`)
      } catch (e) {
        fail((e as Error).message)
      }
    }
    const logs = readLogs(dataDir)
    for (const line of errorLines(logs)) fail(`Logged an error: ${line}`)
    printLogs('Running', logs)
  } finally {
    stopWatchingApp()
    if (installed) copyLogs(installed.dataDir, join(out, 'running'))
    // Squirrel stops every process started from the install, the app, the
    // daemon and the provider, before it runs the app's uninstall step.
    console.log('Uninstalling')
    const uninstall = spawnSync(join(root, 'Update.exe'), ['--uninstall'], {
      timeout: UNINSTALL_MS,
    })
    if (installed) {
      // Before the library is deleted, which takes the uninstall step's log with it.
      copyLogs(installed.dataDir, join(out, 'uninstall'))
      const logs = readLogs(installed.dataDir)
      printLogs('Uninstall', logs)
      // The running app's errors were reported above.
      const before = new Set(errorLines(readLogs(join(out, 'running'))))
      for (const line of errorLines(logs)) {
        if (!before.has(line)) leftover(`Logged an error while uninstalling: ${line}`)
      }
    }
    if (uninstall.status !== 0) {
      fail(`Update.exe --uninstall exited with ${uninstall.status}: ${output(uninstall)}`)
    }
    const gone: Array<[string, string]> = [[root, 'the install']]
    if (installed) {
      gone.push([installed.folder, 'the File Explorer folder'], [installed.dataDir, 'the library'])
    }
    for (const [path, what] of gone) {
      await waitFor(`${what} at ${path} was not removed`, UNINSTALL_MS, () =>
        existsSync(path) ? null : true,
      )
        .then(() => passed(`uninstalling removed ${what}`))
        .catch((e: Error) => leftover(e.message))
    }
    if (installed) {
      // The uninstall step logs as it goes, and on a slow machine it is still
      // going when Update.exe returns, so what it wrote is read again here,
      // from whatever the uninstall left.
      copyLogs(installed.dataDir, join(out, 'after'))
      const after = readLogs(installed.dataDir)
      printLogs('After the uninstall', after)
      const seen = new Set([
        ...errorLines(readLogs(join(out, 'running'))),
        ...errorLines(readLogs(join(out, 'uninstall'))),
      ])
      for (const line of errorLines(after)) {
        if (!seen.has(line)) leftover(`Logged an error while uninstalling: ${line}`)
      }
      try {
        if (hasSyncRoot(installed.domainId)) {
          leftover(`The sync root for ${installed.domainId} is still registered`)
        } else passed('uninstalling removed the sync root')
      } catch (e) {
        fail((e as Error).message)
      }
    }
  }
  return failures
}

if (import.meta.main) {
  const [artifacts, out] = process.argv.slice(2)
  if (!artifacts || !out) {
    throw new Error(
      'usage: bun build/windowsInstallCheck.ts <folder with Setup.exe> <folder for logs>',
    )
  }
  const failures = await installCheck(artifacts, out)
  if (failures.length > 0) {
    console.log(`\n${failures.length} problem(s) with the installed app.`)
    process.exit(1)
  }
  console.log('\nThe installed app came up and uninstalled cleanly.')
}
