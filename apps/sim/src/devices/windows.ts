/**
 * A device that is the desktop app running in the Windows VM: Electron from
 * this checkout's source, built in the VM, the daemon it starts, also from
 * source, and the provider process behind its File Explorer folder.
 * `explorer*` acts on that folder with ordinary file operations made in the
 * VM, which reach the provider through Windows' Cloud Files, the path a
 * person's File Explorer takes.
 *
 * Each start sends the checkout to the VM, uncommitted work included, and
 * rebuilds what changed, so starting the device again picks up an edit made
 * on the Mac. Calls, queries and logs go through the agent in the VM's desktop
 * session, which reaches the daemon's socket and files there.
 *
 * With `SIM_WINDOWS_BUILD=installed` the device runs the `test` build instead,
 * made from the same checkout by the app's own Windows build and installed by
 * its Setup.exe for the test account. The app then starts its bundled daemon
 * and provider under the Bun it ships, which the source build never runs, so
 * a fault in that Bun shows here. sim still runs the CLI, and removes the
 * folder before and after the device, from source under the VM's Bun, since
 * those are its own steps and not what a scenario tests. `takeFolderDown`,
 * which a scenario tests, runs the app's own provider.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { leaseHolder, releaseLease, takeLease } from '../desktop-lock'
import { networkControl } from '../network'
import { defaultSessionName, REPO_ROOT, type Session } from '../session'
import { waitFor } from '../wait'
import { GUEST, psQuote, TEST_USER, VM_NAME, WindowsHost } from '../windows/host'
import { parallelsInstalled } from '../windows/vm'
import { inputKey, snapshotWorkingTree, syncCheckout } from '../windows/sync'
import { desktopIdentity } from './desktop'
import { LIBRARY_QUERY, toLibrary } from './library'
import type { Device, LibraryEntry } from './types'

/**
 * What Windows holds for a file in the File Explorer folder, which is what
 * File Explorer draws the file's status icon from.
 */
export type ExplorerState = {
  size: number | null
  directory: boolean
  /** Its bytes are not on the PC, the cloud icon. */
  cloudOnly: boolean
  /** Always keep on this device, the filled green circle. */
  pinned: boolean
  /** Free up space was chosen, so Windows may drop the bytes again. */
  unpinned: boolean
  /** A Cloud Files placeholder. A plain file in the folder shows sync-pending. */
  placeholder: boolean
  /** The tick when set, the sync-pending arrows when not. */
  inSync: boolean
  /**
   * The placeholder's file identity, a line each: the item id, the content
   * version its bytes belong to and, for a file out of sync whose bytes the
   * daemon has, the file's inode, modified time and size as they were then,
   * and the library that had them.
   */
  identity: string | null
}

/** The app, its daemon and its provider, which run from the worktree. */
const APP_PROCESSES = 'D:\\sia\\worktrees\\'

/**
 * The identities the app runs under from source and installed, which name its
 * folder and its mount. They come from the committed example env files
 * alone, since the VM's copy of the checkout has no gitignored file.
 */
const SOURCE_IDENTITY = desktopIdentity('dev', undefined, false)
const INSTALLED_IDENTITY = desktopIdentity('test', undefined, false)

/** The installed test build's executable, which the build names after the app without spaces. */
const INSTALLED_EXE = `${INSTALLED_IDENTITY.appName.replace(/\s+/g, '')}.exe`

/**
 * Where Setup.exe installs the test build for the test account. Squirrel
 * names the folder after the build's package id, the app's name without
 * spaces and with `App` after it (`squirrelPackageName` in the desktop app's
 * Windows build), so the beta's and the shipping app's folders never start
 * with this path and sim never touches either.
 */
const INSTALL_ROOT = `C:\\Users\\${TEST_USER}\\AppData\\Local\\${INSTALLED_EXE.replace(/\.exe$/, '')}App`

/** The Bun that builds an installed build, and the Bun it ships. */
type Buns = { built: string; shipped: string }

/** Which installed build the VM holds, by the key `installerKey` gives it. */
const INSTALLED_KEY = `${GUEST.sessions}\\installed-test-app.key`

/**
 * What every process a Windows device starts has in its command line, and
 * nothing else in the VM does. The app and the processes it starts name the
 * worktree they run from, or for the installed test build its install
 * folder, and a program `holdOpen` starts names the device's folder. The
 * VM's desktop runs one device at a time under the lease, so stopping a
 * device stops everything matching any of the three, of either kind of
 * device, including a copy an earlier start or another checkout left
 * running, which would otherwise hold the app's single-instance lock, or a
 * file open in the File Explorer folder, which keeps the next device's start
 * from removing that folder.
 */
const DEVICE_PROCESSES = [APP_PROCESSES, `${INSTALL_ROOT}\\`, `${GUEST.sessions}\\`]

const LEASE_CONTEXT = `windows-${VM_NAME}`

/**
 * Which build a new Windows device runs, from `SIM_WINDOWS_BUILD`: `source`,
 * the default, or `installed`. `SIM_WINDOWS_RUNTIME` names the Bun version an
 * installed build ships, such as `1.3.14`, and the VM's own Bun ships when it
 * is unset. Null for a device run from source.
 */
export function windowsBuild(
  env: Record<string, string | undefined> = process.env,
): { bun: string | null } | null {
  const build = env.SIM_WINDOWS_BUILD || 'source'
  const bun = env.SIM_WINDOWS_RUNTIME || null
  if (build !== 'source' && build !== 'installed') {
    throw new Error(`SIM_WINDOWS_BUILD is source or installed, not ${build}`)
  }
  if (bun && !/^\d+\.\d+\.\d+$/.test(bun)) {
    throw new Error(`SIM_WINDOWS_RUNTIME is a Bun version such as 1.4.4, not ${bun}`)
  }
  if (build === 'source') {
    if (bun) {
      throw new Error(
        'SIM_WINDOWS_RUNTIME names the Bun an installed build ships, so it needs SIM_WINDOWS_BUILD=installed',
      )
    }
    return null
  }
  return { bun }
}

/** Where a Bun version is kept in the VM to be shipped by an installed build. */
function guestBun(version: string): string {
  return `C:\\Tools\\bun-${version}\\bun.exe`
}

/** Why no Windows device can run on this machine, or null when one can. */
export async function windowsUnavailable(): Promise<string | null> {
  if (!parallelsInstalled()) return 'Windows devices need Parallels Desktop Pro.'
  if ((await new WindowsHost().vm.state()) === 'missing') {
    return `There is no VM named ${VM_NAME}. Run \`bun sim windows create <iso>\` once.`
  }
  return null
}

/**
 * Stops whatever a Windows device left running in the VM when no session
 * holds the VM's desktop, which `prune --all` runs, and returns what it
 * stopped. A stopped VM has nothing running.
 */
export async function release(): Promise<string[]> {
  if (!parallelsInstalled() || leaseHolder(LEASE_CONTEXT)) return []
  const host = new WindowsHost()
  if ((await host.vm.state()) !== 'running') return []
  try {
    return (await killDeviceProcesses(host)) > 0 ? [`Sia Storage in ${VM_NAME}`] : []
  } catch {
    // A VM whose agent does not answer has nothing this could stop.
    return []
  }
}

/** Stops every process `DEVICE_PROCESSES` matches, and returns how many it stopped. */
async function killDeviceProcesses(host: WindowsHost, matches = DEVICE_PROCESSES): Promise<number> {
  let killed = 0
  for (const match of matches) {
    killed += (await host.agent<{ killed: number }>('/kill', { match })).killed ?? 0
  }
  return killed
}

/** Everything `bun install` reads, by path prefix and name. */
const INSTALL_INPUTS = /(^|\/)package\.json$|^bun\.lock$|^patches\//

function installKey(commit: string): string {
  const listing = Bun.spawnSync(['git', 'ls-tree', '-r', commit], { cwd: REPO_ROOT })
  const lines = listing.stdout
    .toString()
    .split('\n')
    .filter((l) => INSTALL_INPUTS.test(l.split('\t')[1] ?? ''))
  return new Bun.CryptoHasher('sha256').update(lines.join('\n')).digest('hex').slice(0, 16)
}

/**
 * Clicks the app's More button, chooses Sign Out from its menu and confirms
 * the dialog, finding each in the app's windows by its accessible name.
 * Chromium builds its accessibility tree only once a client asks for it, so
 * each control is looked for again until it shows. A control with no Invoke
 * is focused and sent Enter. On failure it prints every named control the
 * app's windows hold.
 */
const SIGN_OUT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
$A = [System.Windows.Automation.AutomationElement]
$T = [System.Windows.Automation.ControlType]
function AppWindows {
  $pids = @(Get-Process $env:SIM_APP_PROCESS -ErrorAction SilentlyContinue | ForEach-Object Id)
  $A::RootElement.FindAll('Children', [System.Windows.Automation.Condition]::TrueCondition) |
    Where-Object { $pids -contains $_.Current.ProcessId }
}
function Find([string]$what, [System.Windows.Automation.ControlType[]]$types, [scriptblock]$match) {
  $byType = [System.Windows.Automation.Condition]::FalseCondition
  foreach ($type in $types) {
    $byType = New-Object System.Windows.Automation.OrCondition($byType, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $type)))
  }
  $end = (Get-Date).AddSeconds(30)
  do {
    foreach ($window in AppWindows) {
      foreach ($element in $window.FindAll('Subtree', $byType)) {
        if (& $match $element.Current.Name) { return $element }
      }
    }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $end)
  $found = foreach ($window in AppWindows) {
    foreach ($element in $window.FindAll('Subtree', [System.Windows.Automation.Condition]::TrueCondition)) {
      if ($element.Current.Name) { "$($element.Current.ControlType.ProgrammaticName) $($element.Current.Name)" }
    }
  }
  throw "The app showed no $what within 30 seconds. Its windows hold: $($found -join '; ')"
}
function Press($element) {
  $invoke = $null
  if ($element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
    $invoke.Invoke()
  } else {
    $element.SetFocus()
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  }
}
Press (Find 'More button' @($T::Button) { param($n) $n -eq 'More' })
Press (Find 'Sign Out menu item' @($T::MenuItem) { param($n) $n -like 'Sign Out*' })
# The dialog is Windows' task dialog, whose buttons show as panes.
Press (Find 'Sign Out button' @($T::Button, $T::Pane) { param($n) $n -eq 'Sign Out' })
`

/** How long `holdOpen` keeps a file open when nothing releases it. */
const HOLD_MS = 5 * 60_000

/** How the program `holdOpen` starts ended, as the agent's `/exec` reports it. */
type HeldProgram = { exitCode: number; stdout: string; stderr: string }

export class WindowsDevice implements Device {
  readonly kind = 'windows' as const
  private readonly host = new WindowsHost()

  /** What the app is started with beyond the device's own environment, which `start` sets. */
  private appEnv: Record<string, string> = {}

  constructor(
    readonly name: string,
    private readonly session: Session,
  ) {}

  private get dir(): string {
    return GUEST.deviceDir(this.session.name, this.name)
  }

  private get dataDir(): string {
    return `${this.dir}\\data`
  }

  /** The installed build the device runs, or null when it runs from source. */
  private get installed(): { bun: string | null } | null {
    return this.session.state.devices[this.name]?.installed ?? null
  }

  private get identity() {
    return this.installed ? INSTALLED_IDENTITY : SOURCE_IDENTITY
  }

  /** What every process of the app's own has in its command line. */
  private get appProcesses(): string {
    return this.installed ? `${INSTALL_ROOT}\\` : APP_PROCESSES
  }

  /** The installed build's version folder, `app-<version>`, which holds its executable and `resources`. */
  private async installedAppDir(): Promise<string> {
    const { names } = await this.host.agent<{ names: string[] }>('/file/list', {
      path: INSTALL_ROOT,
    })
    const versions = names.filter((name) => name.startsWith('app-'))
    if (versions.length !== 1) {
      throw new Error(
        `${INSTALL_ROOT} holds ${versions.length} versions of the test build, where sim installs one: ${versions.join(', ')}`,
      )
    }
    return `${INSTALL_ROOT}\\${versions[0]}`
  }

  /**
   * Whether the install folder holds one version with its executable. A
   * removal cut short leaves the installed build's key behind, and the key
   * alone would then skip the install on every start.
   */
  private async installedExeExists(): Promise<boolean> {
    const dir = await this.installedAppDir().catch(() => null)
    if (!dir) return false
    const exe = await this.host.agent<{ exists: boolean }>('/stat', {
      path: `${dir}\\${INSTALLED_EXE}`,
    })
    return exe.exists
  }

  /** The command that starts the app, with the folder it starts in. */
  private async appCommand(): Promise<{ command: string[]; cwd: string }> {
    if (this.installed) {
      const dir = await this.installedAppDir()
      return { command: [`${dir}\\${INSTALLED_EXE}`], cwd: dir }
    }
    return {
      command: [
        `${this.worktree}\\node_modules\\electron\\dist\\electron.exe`,
        `${this.worktree}\\apps\\desktop`,
      ],
      cwd: `${this.worktree}\\apps\\desktop`,
    }
  }

  private get worktree(): string {
    const worktree = this.session.state.devices[this.name]?.target
    if (!worktree) throw new Error(`${this.name} has not started, so it has no worktree in the VM`)
    return worktree
  }

  /** The test account's profile folder, which holds the File Explorer folder. */
  private readonly profile = `C:\\Users\\${TEST_USER}`

  /** The app's File Explorer folder, or a path inside it. */
  explorerPath(path = ''): string {
    const folder = `${this.profile}\\${this.identity.domainDisplay}`
    return path ? `${folder}\\${path.replace(/\//g, '\\')}` : folder
  }

  /**
   * Unregisters the folder with Windows and deletes it, by the provider's
   * own `remove`, so a device starts with none of what an earlier one listed
   * or downloaded. Run while no app is, since a provider still connected to
   * the folder keeps Windows from letting it go.
   */
  private async removeFolder(): Promise<void> {
    const out = await this.runRemove('source')
    // 2 leaves the folder at its name, which is deleted below.
    if (out.exitCode !== 0 && out.exitCode !== 2) {
      throw new Error(`Removing ${this.name}'s File Explorer folder failed: ${out.stderr.trim()}`)
    }
    // `remove` moves the folder to `<folder> (not uploaded)` beside it when it
    // holds a file the library may not keep, such as one a scenario was still
    // uploading when it ended, and a folder left at the name would have the
    // next device's provider print `taken`. Neither belongs to the next device.
    for (const name of await this.explorerFolders()) {
      await this.host.agent('/file/remove', { path: `${this.profile}\\${name}` })
    }
  }

  /**
   * Runs the provider's `remove` on the File Explorer folder, as sign-out
   * does: the source one under the VM's Bun, or for an installed device the
   * app's bundled one under the Bun it ships.
   */
  private async runRemove(
    provider: 'source' | 'app',
  ): Promise<{ exitCode: number; stderr: string }> {
    const args = ['remove', this.explorerPath(), this.identity.domainId]
    const env = { SIA_DATA_DIR: this.dataDir }
    if (provider === 'app' && this.installed) {
      const resources = `${await this.installedAppDir()}\\resources`
      return this.host.agent('/exec', {
        command: [
          `${resources}\\${this.identity.appName} Sync.exe`,
          `${resources}\\provider.js`,
          ...args,
        ],
        cwd: resources,
        env,
      })
    }
    return this.host.agent('/exec', {
      command: [
        GUEST.bun,
        `${this.worktree}\\apps\\desktop\\native\\windows\\provider\\main.ts`,
        ...args,
      ],
      cwd: this.worktree,
      env,
    })
  }

  /**
   * Stops the app, leaving running any program `holdOpen` started, and has
   * the provider take the File Explorer folder down as signing out does.
   * Returns the provider's exit code, which is 2 while the folder is still at
   * its name.
   */
  async takeFolderDown(): Promise<number> {
    await this.shutDown([this.appProcesses])
    return (await this.runRemove('app')).exitCode
  }

  /**
   * The File Explorer folder and the folders sign-out sets aside beside it,
   * `<folder> (not uploaded)`, then `(not uploaded 2)` and on, by name. A
   * folder whose name only starts with the folder's, such as `<folder> Backup`,
   * is not the device's.
   */
  async explorerFolders(): Promise<string[]> {
    const { names } = await this.host.agent<{ names: string[] }>('/file/list', {
      path: this.profile,
    })
    const folder = this.identity.domainDisplay
    return names.filter(
      (name) =>
        name.startsWith(folder) && /^( \(not uploaded( \d+)?\))?$/.test(name.slice(folder.length)),
    )
  }

  /**
   * Signs out as a person does, through UI Automation in the VM's desktop
   * session: opens the app's window, clicks More, chooses Sign Out from the
   * menu and confirms in the dialog. Returns once the dialog's button is
   * pressed. The app then takes the File Explorer folder down, wipes the
   * library and relaunches itself signed out, as a process sim did not start.
   */
  async signOut(): Promise<void> {
    await this.openWindow()
    const out = await this.host.agent<{ exitCode: number; stderr: string }>(
      '/exec',
      {
        command: ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', SIGN_OUT],
        env: { SIM_APP_PROCESS: this.installed ? INSTALLED_EXE.replace(/\.exe$/, '') : 'electron' },
        timeoutMs: 90_000,
      },
      100_000,
    )
    if (out.exitCode !== 0) {
      throw new Error(`Signing ${this.name} out through the app failed: ${out.stderr.trim()}`)
    }
  }

  /**
   * Whether Windows has the app's folder registered as a sync root, asked
   * the way the provider asks it.
   */
  async syncRootRegistered(): Promise<boolean> {
    const syncRoot = `${this.worktree}\\apps\\desktop\\native\\windows\\provider\\syncRoot.ts`
    const out = await this.host.agent<{ exitCode: number; stdout: string; stderr: string }>(
      '/exec',
      {
        command: [
          GUEST.bun,
          '-e',
          `const { syncRootRegistered } = await import(${JSON.stringify(syncRoot)})
console.log(syncRootRegistered(${JSON.stringify(this.identity.domainId)}))`,
        ],
        cwd: this.worktree,
      },
    )
    const answer = out.stdout.trim()
    if (out.exitCode !== 0 || (answer !== 'true' && answer !== 'false')) {
      throw new Error(
        `Asking whether ${this.name}'s sync root is registered failed: ${out.stderr.trim()}`,
      )
    }
    return answer === 'true'
  }

  /** Whether the device's data directory has an account, which signing out deletes. */
  async hasAccount(): Promise<boolean> {
    const { exists } = await this.host.agent<{ exists: boolean }>('/stat', {
      path: `${this.dataDir}\\secrets.json`,
    })
    return exists
  }

  /** The daemon's environment, which the CLI and the app hand on to it alike. */
  private env(networkUrl: string): Record<string, string> {
    return {
      SIA_DATA_DIR: this.dataDir,
      SIA_TEST_MODE: '1',
      SIA_MOCK_NETWORK_URL: networkUrl,
      SIA_SIM_DEVICE: this.name,
      NO_COLOR: '1',
      ...(this.session.state.fastTimers ? { EXPO_PUBLIC_SIM_FAST_TIMERS: '1' } : {}),
    }
  }

  /**
   * Runs a `sia` command from the worktree's source as the test account,
   * through the agent. Over SSH the account could not follow the workspace
   * links `bun install` made, for the reason `WindowsHost.ps` gives.
   */
  async cli(...args: string[]): Promise<string> {
    const networkUrl = await this.vmNetworkUrl()
    const out = await this.host.agent<{ exitCode: number; stdout: string; stderr: string }>(
      '/exec',
      {
        command: [GUEST.bun, `${this.worktree}\\apps\\cli\\src\\index.ts`, ...args],
        cwd: this.worktree,
        env: this.env(networkUrl),
        timeoutMs: 120_000,
      },
      130_000,
    )
    if (out.exitCode !== 0) {
      throw new Error(`sia ${args.join(' ')} failed on ${this.name}: ${out.stderr || out.stdout}`)
    }
    return out.stdout
  }

  /**
   * The key of the installed build a commit makes with `buns`. The daemon is
   * bundled into it, so the CLI's source is among its inputs, and so is the
   * Bun that bundles it as well as the one it ships.
   */
  private installerKey(commit: string, buns: Buns): string {
    const inputs = inputKey(commit, ['apps/cli', 'apps/desktop', 'packages', 'tsconfig.json'])
    return `${installKey(commit)}-${inputs}-bun-${buns.shipped}-built-${buns.built}`
  }

  /**
   * The Bun versions an installed build takes: `built`, the VM's own, which
   * runs the build and bundles the daemon and the provider, and `shipped`,
   * the one the device names or else the VM's. The VM's is read from it,
   * since provisioning replaces that Bun in place.
   */
  private async buns(installed: { bun: string | null }): Promise<Buns> {
    const built = (
      await this.host.mustPs(`& ${psQuote(GUEST.bun)} --version`, "Reading the VM's Bun version")
    ).trim()
    if (!/^\d+\.\d+\.\d+/.test(built)) {
      throw new Error(`The VM's Bun printed ${JSON.stringify(built)} for its version`)
    }
    return { built, shipped: installed.bun ?? built }
  }

  /** Where the test build's Windows build writes its Setup.exe in this worktree. */
  private get installerDir(): string {
    return `${this.worktree}\\apps\\desktop\\dist\\win32\\${this.identity.appName} installer`
  }

  /**
   * Installs and builds what changed since the last start, with a log under
   * the worktree's `.build-cache/windows-desktop`. A step whose inputs match
   * the key it stamped last time is skipped. On failure the log's tail is
   * printed here. For an installed device the last step is the test build's
   * Setup.exe, made without the build's own provider check, since running
   * the provider on this PC is what the device's start checks.
   */
  private async build(commit: string, buns: Buns | null): Promise<void> {
    const install = installKey(commit)
    const build = `${install}-${inputKey(commit, ['apps/desktop', 'packages', 'tsconfig.json'])}`
    const installed = this.installed
    const runtime = installed?.bun ? guestBun(installed.bun) : null
    const fetchRuntime =
      installed?.bun && runtime
        ? `
# The Bun a build ships, fetched once into a folder of its own beside the VM's.
if (-not (Test-Path ${psQuote(runtime)})) {
  $tmp = Join-Path $env:TEMP 'sim-bun-${installed.bun}'
  if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
  New-Item -ItemType Directory -Force $tmp | Out-Null
  Invoke-WebRequest ${psQuote(`https://github.com/oven-sh/bun/releases/download/bun-v${installed.bun}/bun-windows-x64.zip`)} -OutFile "$tmp\\bun.zip" -UseBasicParsing
  Expand-Archive "$tmp\\bun.zip" "$tmp\\bun" -Force
  New-Item -ItemType Directory -Force (Split-Path ${psQuote(runtime)}) | Out-Null
  # Copied under another name first, so a copy cut short is never taken as the Bun.
  Copy-Item (Get-ChildItem "$tmp\\bun" -Recurse -Filter bun.exe | Select-Object -First 1).FullName ${psQuote(`${runtime}.part`)} -Force
  Move-Item -Force ${psQuote(`${runtime}.part`)} ${psQuote(runtime)}
  Remove-Item -Recurse -Force $tmp
}`
        : ''
    // The Windows build bundles into apps/desktop/out, where a source device
    // runs from, so the source build's stamp goes with it and the next source
    // start bundles its own commit again. The installer's own stamp goes when
    // its Setup.exe is gone, such as after dist was cleared, or the step
    // would be skipped and the install find nothing to run.
    const lastStep =
      installed && buns
        ? `if (-not (Test-Path ${psQuote(`${this.installerDir}\\*-setup.exe`)})) {
  Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $cache 'installer.key')
}
Step 'installer' ${psQuote(this.installerKey(commit, buns))} {
  Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $cache 'build.key')
  & ${psQuote(GUEST.bun)} run --cwd apps/desktop build/win32.ts test ${runtime ? `--runtime ${psQuote(runtime)} ` : ''}--no-provider-check
}`
        : `Step 'build' ${psQuote(build)} { & ${psQuote(GUEST.bun)} run --cwd apps/desktop build }`
    const cache = `${this.worktree}\\.build-cache\\windows-desktop`
    const out = await this.host.ps(
      `
Set-Location ${psQuote(this.worktree)}
$cache = ${psQuote(cache)}
New-Item -ItemType Directory -Force $cache | Out-Null
$log = Join-Path $cache 'build.log'
function Step($name, $key, [scriptblock]$run) {
  $stamp = Join-Path $cache "$name.key"
  if ((Test-Path $stamp) -and ((Get-Content $stamp -Raw).Trim() -eq $key)) { Write-Output "$name unchanged"; return }
  # A run that fails partway leaves node_modules or out half replaced, so the
  # old key goes first, or returning to that commit would skip the step.
  if (Test-Path $stamp) { Remove-Item -Force $stamp }
  $started = Get-Date
  "== $name $(Get-Date -Format o)" | Out-File -Append $log
  & $run *>> $log
  if ($LASTEXITCODE) { Get-Content $log -Tail 60; throw "$name failed" }
  Set-Content $stamp $key
  Write-Output ("$name {0:n1}s" -f ((Get-Date) - $started).TotalSeconds)
}
# Electron's binary is downloaded by its own install script, which
# \`bun install\` here leaves unrun, as CI's \`desktop:setup\` step finds.
Step 'install' ${psQuote(install)} {
  & ${psQuote(GUEST.bun)} install --frozen-lockfile
  if (-not $LASTEXITCODE) { & ${psQuote(GUEST.bun)} node_modules\\electron\\install.js }
}${fetchRuntime}
${lastStep}`,
      30 * 60_000,
    )
    if (out.exitCode !== 0) {
      throw new Error(
        `Building the desktop app in the VM failed:\n${(out.stdout + out.stderr).trim()}`,
      )
    }
    for (const line of out.stdout.trim().split('\n')) console.log(`  ${this.name}: ${line.trim()}`)
  }

  /**
   * Installs the test build `build` made, with its Setup.exe in the test
   * account's session as a person would, unless the VM already holds that
   * build. An earlier one is stopped and its folder deleted first, rather
   * than uninstalled through Squirrel, since the app's own uninstall handler
   * (`src/main/squirrel.ts` in the desktop app) leaves a command behind that
   * deletes the package folder 20 seconds later, which would take the new
   * install with it. Any copy of the app running once Setup.exe
   * exits is stopped, since the device starts its own with the session's
   * environment.
   */
  private async install(commit: string, buns: Buns): Promise<void> {
    const key = this.installerKey(commit, buns)
    const current = await this.host.agent<{ text: string }>('/read', { path: INSTALLED_KEY })
    if (current.text.trim() === key && (await this.installedExeExists())) return
    const started = Date.now()
    await this.host.agent('/file/remove', { path: INSTALLED_KEY }).catch(() => {})
    await killDeviceProcesses(this.host, [`${INSTALL_ROOT}\\`])
    const installer = this.installerDir
    const out = await this.host.agent<{ exitCode: number; stdout: string; stderr: string }>(
      '/exec',
      {
        command: [
          'powershell.exe',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$ErrorActionPreference = 'Stop'
if (Test-Path $env:SIM_INSTALL_ROOT) { Remove-Item -Recurse -Force $env:SIM_INSTALL_ROOT }
$setup = Get-ChildItem (Join-Path $env:SIM_INSTALLER '*-setup.exe') | Select-Object -First 1
if (-not $setup) { throw "No Setup.exe in $env:SIM_INSTALLER" }
# WaitForExit waits for Setup.exe alone. Start-Process -Wait would also wait
# for any process it started, such as the app, which runs until stopped.
$p = Start-Process -FilePath $setup.FullName -ArgumentList '--silent' -PassThru
$p.WaitForExit()
if ($p.ExitCode) {
  $log = Join-Path $env:LOCALAPPDATA 'SquirrelTemp\\Squirrel-Install.log'
  throw "Setup.exe exited with $($p.ExitCode): $(Get-Content $log -Tail 20 -ErrorAction SilentlyContinue)"
}`,
        ],
        env: { SIM_INSTALL_ROOT: INSTALL_ROOT, SIM_INSTALLER: installer },
        timeoutMs: 5 * 60_000,
      },
      5 * 60_000 + 10_000,
    )
    if (out.exitCode !== 0) {
      throw new Error(`Installing the test build in ${VM_NAME} failed: ${out.stderr.trim()}`)
    }
    await killDeviceProcesses(this.host, [`${INSTALL_ROOT}\\`])
    await this.host.agent('/file/write', {
      path: INSTALLED_KEY,
      base64: Buffer.from(key).toString('base64'),
    })
    console.log(`  ${this.name}: installed ${((Date.now() - started) / 1000).toFixed(1)}s`)
  }

  private async vmNetworkUrl(): Promise<string> {
    return networkControl(this.session).listen(await this.host.vm.hostAddress())
  }

  private holdsLease(): boolean {
    return leaseHolder(LEASE_CONTEXT) === this.session.name
  }

  /**
   * The VM's desktop session runs one copy of the app, so the lease comes
   * first, and every app and daemon a device left behind is stopped before
   * the build, since Windows will not replace an executable or a library a
   * running process holds open. `appEnv` is added to the app's environment
   * for this start and every later one.
   */
  async start(
    opts: { relaunchAfterCrash?: boolean; appEnv?: Record<string, string> } = {},
  ): Promise<void> {
    if (opts.appEnv) this.appEnv = opts.appEnv
    await takeLease(LEASE_CONTEXT, 'Sia Storage', this.session.name, {
      waitsFor: `the desktop of the Windows VM ${VM_NAME}`,
    })
    await this.host.ready()
    const networkUrl = await this.vmNetworkUrl()
    const { commit, worktree } = await syncCheckout(this.host, defaultSessionName())
    await this.session.update((s) => {
      s.devices[this.name].target = worktree
    })
    await this.stop()
    // A session's device names reuse the same folder in the VM, so a new
    // device would otherwise start on an earlier one's library and account.
    const first = !this.session.state.devices[this.name]?.prepared
    if (first) {
      await this.host.mustPs(
        `if (Test-Path ${psQuote(this.dir)}) { Remove-Item -Recurse -Force ${psQuote(this.dir)} }`,
        `Clearing ${this.name}'s folder`,
      )
    }
    const installed = this.installed
    const buns = installed ? await this.buns(installed) : null
    await this.build(commit, buns)
    if (buns) await this.install(commit, buns)
    // After the build, since the provider that removes the File Explorer
    // folder runs from the worktree's source.
    if (first) {
      await this.removeFolder()
      await this.session.update((s) => {
        s.devices[this.name].prepared = true
      })
    }
    const served = await this.servings()
    if (!(await this.hasAccount())) await this.cli('connect')
    await this.launch(networkUrl)
    await waitFor(
      `${this.name} daemon to answer`,
      () => this.ipc('ping', {}, 2_000).then(() => true),
      { timeoutMs: 90_000, intervalMs: 1000 },
    ).catch(async (e: unknown) => {
      // The app writes nothing to its own log when it fails before its logger
      // is up, such as a module that does not load on Windows, and then only
      // Electron's stderr says why.
      const read = (path: string) =>
        this.host
          .agent<{ text: string }>('/read', { path, lines: 30 })
          .then((r) => r.text.trim() || '(empty)')
          .catch(() => '(unreadable)')
      throw new Error(
        `${e instanceof Error ? e.message : String(e)}\n` +
          `electron.log:\n${await read(`${this.dir}\\electron.log`)}\n` +
          `desktop.log:\n${await read(`${this.dataDir}\\desktop.log`)}\n` +
          `daemon.log:\n${await read(`${this.dataDir}\\daemon.log`)}`,
      )
    })
    await this.waitForFolder(served)
    // Recorded only once the app answers, so a start that failed partway is
    // started again by the next `up` rather than taken as current.
    await this.session.update((s) => {
      s.devices[this.name].commit = commit
    })
  }

  async refresh(): Promise<boolean> {
    // A network that died and came back on its old port lost the listener the
    // VM reaches it on, and `up` restarts devices only when the port changed.
    if (await this.vmRunning()) await this.vmNetworkUrl()
    const commit = snapshotWorkingTree(defaultSessionName())
    if (commit === this.session.state.devices[this.name]?.commit) return false
    await this.start()
    return true
  }

  /**
   * Starts the app with the device's environment. An installed build starts
   * its bundled daemon under the Bun it ships, which is what it is run to
   * test, so only the source build is pointed at the daemon's source.
   */
  private async launch(networkUrl: string): Promise<void> {
    const daemon = this.installed
      ? {}
      : {
          SIA_DAEMON_SCRIPT: `${this.worktree}\\apps\\cli\\src\\index.ts`,
          SIA_DAEMON_RUNTIME: GUEST.bun,
        }
    await this.host.agent('/spawn', {
      key: this.name,
      ...(await this.appCommand()),
      env: { ...this.env(networkUrl), ...daemon, ...this.appEnv },
      log: `${this.dir}\\electron.log`,
    })
  }

  /**
   * Opens the app's main window the way launching it again does: the second
   * copy hands over to the running one, which shows the window, and exits.
   * An app started with an account shows only its tray icon until asked.
   */
  async openWindow(): Promise<void> {
    if (!(await this.isRunning()))
      throw new Error(`${this.name} is not running, so it has no window to open`)
    await this.host.agent('/spawn', { key: `${this.name}:open`, ...(await this.appCommand()) })
  }

  private ipc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<unknown> {
    return this.host
      .agent<{ result: unknown }>(
        '/ipc',
        { path: `${this.dataDir}\\daemon.sock`, method, params, timeoutMs },
        timeoutMs + 5_000,
      )
      .then((r) => r.result)
  }

  /** Attaches to the VM when it runs, and says whether it does. */
  private async vmRunning(): Promise<boolean> {
    if ((await this.host.vm.state()) !== 'running') return false
    await this.host.attach()
    return true
  }

  /**
   * Asks the daemon to shut down, which ends its uploads cleanly, then stops
   * the app and anything else a device left running.
   */
  async stop(): Promise<void> {
    await this.shutDown(DEVICE_PROCESSES)
  }

  /** Shuts the daemon down as `stop` says, then stops the processes `matches` names. */
  private async shutDown(matches: string[]): Promise<void> {
    // The match spans every session's processes, and a session still waiting
    // for the lease would stop the one using the VM.
    if (!this.holdsLease() || !(await this.vmRunning())) return
    // The daemon closes its pipe before it finishes its uploads and closes its
    // database, so a ping that fails does not yet mean it can be killed. Its
    // process exiting does, and the lock file holds its pid.
    const pid = await this.daemonPid()
    await this.ipc('shutdown', {}, 5_000).catch(() => {})
    if (pid !== null) {
      await waitFor(
        `${this.name} daemon to exit`,
        async () => !(await this.host.agent<{ alive: boolean }>('/alive', { pid })).alive,
        { timeoutMs: 15_000, intervalMs: 500 },
      ).catch(() => {})
    }
    await killDeviceProcesses(this.host, matches)
  }

  async kill(): Promise<void> {
    if (!this.holdsLease() || !(await this.vmRunning())) return
    await killDeviceProcesses(this.host)
  }

  /** The pid the daemon's lock file holds, or null when it holds none. */
  async daemonPid(): Promise<number | null> {
    const lock = await this.host.agent<{ text: string }>('/read', {
      path: `${this.dataDir}\\daemon.lock`,
    })
    const pid = Number.parseInt(lock.text, 10)
    return pid > 0 ? pid : null
  }

  /**
   * Kills the daemon and leaves the app and its provider running, as a
   * daemon that crashed does, and returns once its process is gone. The app
   * starts another.
   */
  async killDaemon(): Promise<void> {
    const pid = await this.daemonPid()
    const alive = async (p: number) =>
      (await this.host.agent<{ alive: boolean }>('/alive', { pid: p })).alive
    if (pid === null || !(await alive(pid))) {
      throw new Error(`${this.name} has no daemon running to kill`)
    }
    const { killed } = await this.host.agent<{ killed: number }>('/kill', { pid })
    if (killed !== 1) throw new Error(`The agent did not kill ${this.name}'s daemon, pid ${pid}`)
    await waitFor(`${this.name} daemon to die`, async () => !(await alive(pid)), {
      timeoutMs: 5_000,
      intervalMs: 100,
    })
  }

  /** Whether the app runs and its daemon answers. */
  async isRunning(): Promise<boolean> {
    try {
      if (!(await this.vmRunning())) return false
      const app = await this.host.agent<{ alive: boolean }>('/alive', { key: this.name })
      return app.alive && (await this.ipc('ping', {}, 2_000).then(() => true))
    } catch {
      return false
    }
  }

  async call<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    return (await this.ipc(`ds:${method.split('.').join(':')}`, { args })) as T
  }

  async sql<T = Record<string, unknown>>(query: string, ...params: unknown[]): Promise<T[]> {
    const { rows } = await this.host.agent<{ rows: T[] }>('/sql', {
      path: `${this.dataDir}\\data.db`,
      query,
      params,
    })
    return rows
  }

  /**
   * Closes every file `holdOpen` holds, then stops the app, removes its File
   * Explorer folder, deletes the device's folder in the VM and frees the VM's
   * desktop for the next session, when this session holds it.
   */
  async dispose(): Promise<void> {
    // Windows will not delete a folder with a file in it held open.
    for (const path of [...this.holds.keys()]) await this.release(path).catch(() => {})
    if (this.holdsLease()) {
      try {
        await this.stop().catch(() => {})
        if (await this.vmRunning()) {
          await this.removeFolder().catch(() => {})
          await this.host
            .mustPs(
              `if (Test-Path ${psQuote(this.dir)}) { Remove-Item -Recurse -Force ${psQuote(this.dir)} }`,
              'Clearing',
            )
            .catch(() => {})
        }
      } finally {
        releaseLease(LEASE_CONTEXT)
      }
    }
    await this.session.update((s) => {
      delete s.devices[this.name].prepared
    })
  }

  /** Names in a directory of the File Explorer folder. */
  async explorerList(dir = ''): Promise<string[]> {
    const { names } = await this.host.agent<{ names: string[] }>('/file/list', {
      path: this.explorerPath(dir),
    })
    return names
  }

  /** Reads a file through File Explorer's folder, which downloads it first when it is not on the PC. */
  async explorerRead(path: string, timeoutMs = 120_000): Promise<Uint8Array> {
    const bytes = await this.host.agent<ArrayBuffer>(
      '/file/read',
      { path: this.explorerPath(path) },
      timeoutMs,
    )
    return new Uint8Array(bytes)
  }

  /**
   * The SHA-256 of a file read through the folder in the VM, for a file too
   * large to bring to this Mac to hash.
   */
  async explorerHash(path: string, timeoutMs = 10 * 60_000): Promise<string> {
    const { sha256 } = await this.host.agent<{ sha256: string }>(
      '/file/hash',
      { path: this.explorerPath(path) },
      timeoutMs,
    )
    return sha256
  }

  /** The bytes the VM's `C:` drive has written since it started, by Windows' own counter. */
  async diskWritten(): Promise<number> {
    const out = await this.host.agent<{ exitCode: number; stdout: string; stderr: string }>(
      '/exec',
      {
        command: [
          'powershell.exe',
          '-NoProfile',
          '-Command',
          "(Get-CimInstance Win32_PerfRawData_PerfDisk_LogicalDisk | Where-Object Name -eq 'C:').DiskWriteBytesPersec",
        ],
      },
    )
    const count = out.stdout.trim()
    if (out.exitCode !== 0 || !/^\d+$/.test(count)) {
      throw new Error(
        `Reading the write counter of ${VM_NAME}'s C: drive failed: ${out.stderr.trim() || `it printed "${count}"`}`,
      )
    }
    return Number(count)
  }

  async explorerWrite(path: string, bytes: Uint8Array): Promise<void> {
    await this.host.agent('/file/write', {
      path: this.explorerPath(path),
      base64: Buffer.from(bytes).toString('base64'),
    })
  }

  async explorerRename(from: string, to: string): Promise<void> {
    await this.host.agent('/file/rename', {
      from: this.explorerPath(from),
      to: this.explorerPath(to),
    })
  }

  async explorerRemove(path: string): Promise<void> {
    await this.host.agent('/file/remove', { path: this.explorerPath(path) })
  }

  /**
   * Deletes a file or a folder in the folder as File Explorer's Delete does,
   * by moving it to the Recycle Bin.
   */
  async explorerRecycle(path: string): Promise<void> {
    const out = await this.host.agent<{ exitCode: number; stderr: string }>('/exec', {
      command: [
        'powershell.exe',
        '-NoProfile',
        '-Command',
        `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName Microsoft.VisualBasic
if (Test-Path -LiteralPath $env:SIM_FILE -PathType Container) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:SIM_FILE, 'OnlyErrorDialogs', 'SendToRecycleBin')
} else {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:SIM_FILE, 'OnlyErrorDialogs', 'SendToRecycleBin')
}`,
      ],
      env: { SIM_FILE: this.explorerPath(path) },
    })
    if (out.exitCode !== 0) {
      throw new Error(`Moving ${path} to the Recycle Bin failed: ${out.stderr.trim()}`)
    }
  }

  /**
   * Puts a file or folder deleted from `path` to the Recycle Bin back there,
   * as the Recycle Bin's Restore does: the item, which the Recycle Bin keeps
   * as its `$R` entry, moves back to the path its `$I` record names, and the
   * record goes. Of several items deleted from the path, as earlier runs
   * leave, the one deleted last.
   */
  async explorerPutBack(path: string): Promise<void> {
    const out = await this.host.agent<{ exitCode: number; stderr: string }>('/exec', {
      command: [
        'powershell.exe',
        '-NoProfile',
        '-Command',
        `$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$bin = Join-Path 'C:\\$Recycle.Bin' $sid
$latest = $null
$latestAt = [Int64]::MinValue
foreach ($record in Get-ChildItem -LiteralPath $bin -Force -Filter '$I*') {
  $bytes = [IO.File]::ReadAllBytes($record.FullName)
  $units = [BitConverter]::ToInt32($bytes, 24)
  $from = [Text.Encoding]::Unicode.GetString($bytes, 28, ($units - 1) * 2)
  $at = [BitConverter]::ToInt64($bytes, 16)
  if ($from -ieq $env:SIM_FILE -and $at -gt $latestAt) { $latest = $record; $latestAt = $at }
}
if (-not $latest) { throw "Nothing in the Recycle Bin was deleted from $env:SIM_FILE" }
Move-Item -LiteralPath (Join-Path $bin ('$R' + $latest.Name.Substring(2))) -Destination $env:SIM_FILE
Remove-Item -LiteralPath $latest.FullName -Force`,
      ],
      env: { SIM_FILE: this.explorerPath(path) },
    })
    if (out.exitCode !== 0) {
      throw new Error(`Putting ${path} back from the Recycle Bin failed: ${out.stderr.trim()}`)
    }
  }

  /**
   * Makes the position the provider saved in the volume's change journal name
   * another journal, as a journal deleted and made again does, so that at its
   * next start it cannot tell when the changes made since were made. Run
   * while the app is quit.
   */
  async forgetJournalPosition(): Promise<void> {
    const out = await this.host.agent<{ exitCode: number; stderr: string }>('/exec', {
      command: [
        GUEST.bun,
        '-e',
        `const { Database } = require('bun:sqlite')
const { readdirSync } = require('node:fs')
const dir = process.env.SIM_DIR
let saved = 0
for (const name of readdirSync(dir).filter((n) => n.endsWith('.db'))) {
  const db = new Database(require('node:path').join(dir, name))
  saved += db.run("UPDATE meta SET value = json_set(value, '$.journal', '1') WHERE key = 'position'").changes
  db.close()
}
if (saved === 0) throw new Error('No saved position in ' + dir)`,
      ],
      env: { SIM_DIR: `${this.dataDir}\\provider` },
    })
    if (out.exitCode !== 0) {
      throw new Error(`Changing the saved journal position failed: ${out.stderr.trim()}`)
    }
  }

  /** The VM's clock, in milliseconds since 1970, which stamps what is done in its folder. */
  async clock(): Promise<number> {
    const out = await this.host.agent<{ exitCode: number; stdout: string; stderr: string }>(
      '/exec',
      {
        command: [
          'powershell.exe',
          '-NoProfile',
          '-Command',
          '[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
        ],
      },
    )
    const now = Number(out.stdout.trim())
    if (out.exitCode !== 0 || !Number.isFinite(now)) {
      throw new Error(`Reading the VM's clock failed: ${out.stderr.trim()}`)
    }
    return now
  }

  /** The programs `holdOpen` started, by the path each holds, with the file that ends it. */
  private readonly holds = new Map<string, { done: Promise<HeldProgram>; release: string }>()

  /**
   * Opens a file in the folder for reading and holds it open, sharing reads
   * and nothing else, as a program does that lets nobody rename or delete
   * the file it works on. Returns once the file is open. `release` closes it.
   */
  async holdOpen(path: string): Promise<void> {
    if (this.holds.has(path)) throw new Error(`${path} is already held open on ${this.name}`)
    // Downloaded first, so that opening it does not wait on a fetch.
    await this.explorerRead(path)
    const mark = `${this.dir}\\held-${crypto.randomUUID()}`
    const release = `${mark}-release`
    // The two paths are in the script rather than its environment, so the
    // program's command line names the device's folder and stopping the
    // device ends it, even once the process that started it is gone.
    const done = this.host.agent<HeldProgram>(
      '/exec',
      {
        command: [
          'powershell.exe',
          '-NoProfile',
          '-Command',
          `$ErrorActionPreference = 'Stop'
$file = [IO.File]::Open($env:SIM_FILE, 'Open', 'Read', 'Read')
Set-Content -Path ${psQuote(mark)} -Value 1
while (-not (Test-Path ${psQuote(release)})) { Start-Sleep -Milliseconds 200 }
$file.Close()`,
        ],
        env: { SIM_FILE: this.explorerPath(path) },
        timeoutMs: HOLD_MS,
      },
      HOLD_MS + 10_000,
    )
    const ended: { out?: HeldProgram } = {}
    done.then(
      (out) => {
        ended.out = out
      },
      (e: unknown) => {
        ended.out = { exitCode: -1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }
      },
    )
    this.holds.set(path, { done, release })
    const failed = async (why: string) => {
      this.holds.delete(path)
      // Ends a program that opens the file after this gives up on it.
      await this.host.agent('/file/write', { path: release, base64: '' }).catch(() => {})
      return new Error(`Holding ${path} open on ${this.name} failed: ${why}`)
    }
    const deadline = Date.now() + 60_000
    while (!(await this.host.agent<{ exists: boolean }>('/stat', { path: mark })).exists) {
      if (ended.out) {
        throw await failed(
          ended.out.stderr.trim() || `PowerShell exited with ${ended.out.exitCode}`,
        )
      }
      if (Date.now() > deadline) throw await failed('the file was not open within a minute')
      await Bun.sleep(500)
    }
  }

  /**
   * Closes a file `holdOpen` opened, and returns once the program holding it
   * has ended. Throws when it ended in failure, with PowerShell's error.
   */
  async release(path: string): Promise<void> {
    const held = this.holds.get(path)
    if (!held) return
    this.holds.delete(path)
    await this.host.agent('/file/write', { path: held.release, base64: '' })
    const out = await held.done
    if (out.exitCode !== 0) {
      throw new Error(
        `The program holding ${path} open on ${this.name} exited with ${out.exitCode}: ${out.stderr.trim()}`,
      )
    }
  }

  /**
   * Saves a file in the folder twice in place, as a program does, each time
   * with new random bytes of the file's size and its modified time set back
   * through the program's own handle, so that only the bytes tell the saves
   * apart. The second save starts once the provider has a copy of the first
   * in the handoff folder, so it lands while the first is being sent. A
   * write the copy blocks is tried again until the copy is done. Returns the
   * SHA-256 of each save's bytes.
   */
  async saveTwiceWhileSending(path: string): Promise<{ first: string; second: string }> {
    const out = await this.host.agent<{ exitCode: number; stdout: string; stderr: string }>(
      '/exec',
      {
        command: [
          'powershell.exe',
          '-NoProfile',
          '-Command',
          `$ErrorActionPreference = 'Stop'
Add-Type -Namespace SimSave -Name Native -MemberDefinition '[DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetFileTime(Microsoft.Win32.SafeHandles.SafeFileHandle file, IntPtr created, IntPtr accessed, ref long written);'
$path = $env:SIM_FILE
$size = (Get-Item -LiteralPath $path).Length
$time = (Get-Item -LiteralPath $path).LastWriteTimeUtc.ToFileTimeUtc()
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$sha = [Security.Cryptography.SHA256]::Create()
$saves = 1..2 | ForEach-Object {
  $bytes = New-Object byte[] $size
  $rng.GetBytes($bytes)
  @{ bytes = $bytes; hash = ([BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '').ToLower() }
}
function Save($bytes) {
  $deadline = (Get-Date).AddSeconds(30)
  while ($true) {
    try { $file = [IO.File]::Open($path, 'Open', 'Write', 'ReadWrite'); break }
    catch [IO.IOException] { if ((Get-Date) -gt $deadline) { throw } }
  }
  try {
    $file.Write($bytes, 0, $size)
    $file.Flush()
    $written = $time
    if (-not [SimSave.Native]::SetFileTime($file.SafeFileHandle, [IntPtr]::Zero, [IntPtr]::Zero, [ref]$written)) { throw 'SetFileTime failed' }
  } finally { $file.Close() }
}
# Windows tells the provider at once when the file closes, so the copy can
# be made before Save returns, and the watcher's events are queued from
# before the first save.
$watcher = New-Object IO.FileSystemWatcher $env:SIM_HANDOFF
Register-ObjectEvent $watcher Created -SourceIdentifier copied | Out-Null
$watcher.EnableRaisingEvents = $true
Save $saves[0].bytes
if (-not (Wait-Event -SourceIdentifier copied -Timeout 60)) { throw 'The provider made no copy of the first save within a minute' }
Save $saves[1].bytes
$first = $saves[0].hash
$second = $saves[1].hash
"$first $second"`,
        ],
        env: { SIM_FILE: this.explorerPath(path), SIM_HANDOFF: `${this.dataDir}\\handoff` },
        timeoutMs: 150_000,
      },
      160_000,
    )
    const [first, second] = out.stdout.trim().split(' ')
    if (out.exitCode !== 0 || !second) {
      throw new Error(
        `Saving ${path} twice on ${this.name} failed: ${out.stderr.trim() || out.stdout}`,
      )
    }
    return { first, second }
  }

  /** What File Explorer shows for each file, read through the agent in one call. */
  async explorerStates(paths: string[]): Promise<ExplorerState[]> {
    const { states } = await this.host.agent<{
      states: ({ path: string; exists: false } | (ExplorerState & { path: string; exists: true }))[]
    }>('/file/state', { paths: paths.map((p) => this.explorerPath(p)) })
    return states.map((state, i) => {
      if (!state.exists)
        throw new Error(`${paths[i]} is not in ${this.name}'s File Explorer folder`)
      const { path: _path, exists: _exists, ...rest } = state
      return rest
    })
  }

  /** What File Explorer shows for a file: its size, where its bytes are, its pin and its sync icon. */
  async explorerState(path: string): Promise<ExplorerState> {
    return (await this.explorerStates([path]))[0]
  }

  /**
   * Chooses a command from the menu File Explorer shows for a file, by the
   * name the menu gives it, and fails when the menu has none by that name.
   * The shell runs the command on the calling thread's message loop, so the
   * script keeps one going for two seconds.
   */
  private async chooseFromMenu(path: string, command: string): Promise<void> {
    const target = this.explorerPath(path)
    const out = await this.host.agent<{ exitCode: number; stderr: string }>('/exec', {
      command: [
        'powershell.exe',
        '-NoProfile',
        '-Command',
        `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$file = Get-Item -LiteralPath $env:SIM_FILE
$verb = (New-Object -ComObject Shell.Application).Namespace($file.DirectoryName).ParseName($file.Name).Verbs() |
  Where-Object Name -eq $env:SIM_COMMAND
if (-not $verb) { throw "File Explorer's menu has no $env:SIM_COMMAND for this file" }
$verb.DoIt()
$end = (Get-Date).AddSeconds(2)
while ((Get-Date) -lt $end) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 50 }`,
      ],
      env: { SIM_FILE: target, SIM_COMMAND: command },
    })
    if (out.exitCode !== 0) {
      throw new Error(
        `Choosing "${command}" from File Explorer's menu for ${path} failed: ${out.stderr.trim()}`,
      )
    }
  }

  /** Chooses Free up space for a file in File Explorer's menu. */
  async freeUpSpace(path: string): Promise<void> {
    await this.chooseFromMenu(path, 'Free up space')
  }

  /** Chooses Always keep on this device for a file in File Explorer's menu. */
  async keepOnDevice(path: string): Promise<void> {
    await this.chooseFromMenu(path, 'Always keep on this device')
  }

  async addFile(): Promise<{ id: string; name: string }> {
    throw new Error(
      `Adding a file from this Mac to ${this.name} in the Windows VM is not built yet`,
    )
  }

  async library(): Promise<LibraryEntry[]> {
    return toLibrary(await this.sql(LIBRARY_QUERY))
  }

  /** The daemon's log, as `logs` reads a Mac desktop device's. The app's is `appLog`. */
  async logs(lines = 50): Promise<string> {
    const path = `${this.dataDir}\\daemon.log`
    return (await this.host.agent<{ text: string }>('/read', { path, lines })).text
  }

  /** The Electron app's own log, beside the daemon's in its data directory. */
  async appLog(lines = 50): Promise<string> {
    return (
      await this.host.agent<{ text: string }>('/read', {
        path: `${this.dataDir}\\desktop.log`,
        lines,
      })
    ).text
  }

  /** How many times the provider has logged that it serves the folder. */
  private async servings(): Promise<number> {
    const { text } = await this.host.agent<{ text: string }>('/read', {
      path: `${this.dataDir}\\provider.log`,
    })
    return text.split('\n').filter((line) => /\[provider\] serving\b/.test(line)).length
  }

  /**
   * Waits until the provider started after `served` of its `serving` lines
   * serves the folder, and the app has told the daemon of it. A file saved in
   * the folder before that goes nowhere, or to a daemon that does not yet
   * record what File Explorer holds. The daemon keeps the folder it was told
   * of across a restart, so that alone says nothing about this provider.
   * A provider that cannot start, such as one whose Bun cannot compile its C
   * shim, leaves the app and its daemon running with no folder, and only the
   * provider's log says why, so a timeout carries its last lines.
   */
  async waitForFolder(served: number, timeoutMs = 60_000): Promise<void> {
    await waitFor(
      `${this.name}'s File Explorer folder`,
      async () =>
        (await this.call('settings.getMount')) !== null && (await this.servings()) > served,
      { timeoutMs, intervalMs: 500 },
    ).catch(async (e: unknown) => {
      const log = await this.providerLog(30).catch(() => '(unreadable)')
      throw new Error(
        `${e instanceof Error ? e.message : String(e)}\nprovider.log:\n${log.trim() || '(empty)'}`,
      )
    })
  }

  /** The provider's log, beside the daemon's, which says what it did with the folder. */
  async providerLog(lines = 50): Promise<string> {
    return (
      await this.host.agent<{ text: string }>('/read', {
        path: `${this.dataDir}\\provider.log`,
        lines,
      })
    ).text
  }

  /**
   * Opens the File Explorer folder in an Explorer window, in front of the
   * app, so a screenshot shows each file's status icon. The VM is a test
   * machine with nothing else on its screen.
   */
  async show(): Promise<string> {
    await this.host.agent('/spawn', {
      key: `${this.name}:explorer`,
      command: ['explorer.exe', this.explorerPath()],
    })
    return `${this.name}'s File Explorer folder is open in ${VM_NAME}. \`device screenshot ${this.name} <file>\` captures it.`
  }

  /**
   * The VM's desktop as a PNG, taken by the agent in the desktop session. A
   * session that hangs, or an agent that is not running, falls back to the
   * VM's own capture of its display, which can come back black for a moment
   * while a window starts drawing.
   */
  async screenshot(path: string): Promise<void> {
    if ((await this.host.vm.state()) !== 'running') {
      throw new Error(`${VM_NAME} is not running, so there is no screen to capture`)
    }
    try {
      const png = await this.host.agent<ArrayBuffer>('/screenshot', {}, 30_000)
      writeFileSync(path, new Uint8Array(png))
    } catch {
      await this.host.vm.screenshot(path)
    }
  }

  /**
   * The app's, the provider's and the daemon's logs, a copy of the app's
   * database, and the folder's top level as text, each entry with what File
   * Explorer shows for it. Each is asked of the agent at once, so one that
   * hangs holds up none of the others.
   */
  async captureMore(dir: string): Promise<void> {
    const text = (name: string, read: () => Promise<string>) =>
      read()
        .catch(() => '')
        .then((value) => writeFileSync(join(dir, name), value))
    const explorer = async () => {
      let entries: unknown
      try {
        const names = await this.explorerList()
        const states = await this.explorerStates(names)
        entries = names.map((name, i) => ({ name, ...states[i] }))
      } catch (e) {
        entries = { error: e instanceof Error ? e.message : String(e) }
      }
      writeFileSync(join(dir, 'explorer.json'), `${JSON.stringify(entries, null, 2)}\n`)
    }
    const database = async () => {
      const bytes = await this.host.agent<ArrayBuffer>('/sql/snapshot', {
        path: `${this.dataDir}\\data.db`,
      })
      writeFileSync(join(dir, 'data.db'), new Uint8Array(bytes))
    }
    await Promise.allSettled([
      text('desktop.log', () => this.appLog(500)),
      text('provider.log', () => this.providerLog(500)),
      text('daemon.log', () => this.logs(500)),
      explorer(),
      database(),
    ])
  }

  /**
   * Keeps the logs, the database and the folder's state for a failed run,
   * since the device's folder in the VM is deleted when the device is handed
   * back. The screenshot is taken beside the rest, so a hung agent request
   * cannot use up the runner's time for keeping evidence before it.
   */
  async preserve(dir: string): Promise<void> {
    // Another session's device is what the VM runs then.
    if (!this.holdsLease() || !(await this.vmRunning())) return
    mkdirSync(dir, { recursive: true })
    await Promise.allSettled([this.captureMore(dir), this.screenshot(join(dir, 'screen.png'))])
  }
}
