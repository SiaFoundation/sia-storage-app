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
 * What every process a Windows device starts has in its command line, and
 * nothing else in the VM does. The app and the processes it starts name the
 * worktree they run from, and a program `holdOpen` starts names the
 * device's folder. The VM's desktop runs one device at a time under the
 * lease, so stopping a device stops everything matching either, including a
 * copy an earlier start or another checkout left running, which would
 * otherwise hold the app's single-instance lock, or a file open in the File
 * Explorer folder, which keeps the next device's start from removing that
 * folder.
 */
const DEVICE_PROCESSES = [APP_PROCESSES, `${GUEST.sessions}\\`]

const LEASE_CONTEXT = `windows-${VM_NAME}`

/** The identity the app runs under from source, which names its folder and its mount. */
const IDENTITY = desktopIdentity('dev')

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
  $pids = @(Get-Process electron -ErrorAction SilentlyContinue | ForEach-Object Id)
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

  private get worktree(): string {
    const worktree = this.session.state.devices[this.name]?.target
    if (!worktree) throw new Error(`${this.name} has not started, so it has no worktree in the VM`)
    return worktree
  }

  /** The test account's profile folder, which holds the File Explorer folder. */
  private readonly profile = `C:\\Users\\${TEST_USER}`

  /** The app's File Explorer folder, or a path inside it. */
  explorerPath(path = ''): string {
    const folder = `${this.profile}\\${IDENTITY.domainDisplay}`
    return path ? `${folder}\\${path.replace(/\//g, '\\')}` : folder
  }

  /**
   * Unregisters the folder with Windows and deletes it, by the provider's
   * own `remove`, so a device starts with none of what an earlier one listed
   * or downloaded. Run while no app is, since a provider still connected to
   * the folder keeps Windows from letting it go.
   */
  private async removeFolder(): Promise<void> {
    const out = await this.runRemove()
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

  /** Runs the provider's `remove` on the File Explorer folder, as sign-out does. */
  private runRemove(): Promise<{ exitCode: number; stderr: string }> {
    return this.host.agent('/exec', {
      command: [
        GUEST.bun,
        `${this.worktree}\\apps\\desktop\\native\\windows\\provider\\main.ts`,
        'remove',
        this.explorerPath(),
        IDENTITY.domainId,
      ],
      cwd: this.worktree,
      env: { SIA_DATA_DIR: this.dataDir },
    })
  }

  /**
   * Stops the app, leaving running any program `holdOpen` started, and has
   * the provider take the File Explorer folder down as signing out does.
   * Returns the provider's exit code, which is 2 while the folder is still at
   * its name.
   */
  async takeFolderDown(): Promise<number> {
    await this.shutDown([APP_PROCESSES])
    return (await this.runRemove()).exitCode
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
    const folder = IDENTITY.domainDisplay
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
console.log(syncRootRegistered(${JSON.stringify(IDENTITY.domainId)}))`,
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
   * Installs and builds what changed since the last start, with a log under
   * the worktree's `.build-cache/windows-desktop`. A step whose inputs match
   * the key it stamped last time is skipped. On failure the log's tail is
   * printed here.
   */
  private async build(commit: string): Promise<void> {
    const install = installKey(commit)
    const build = `${install}-${inputKey(commit, ['apps/desktop', 'packages', 'tsconfig.json'])}`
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
}
Step 'build' ${psQuote(build)} { & ${psQuote(GUEST.bun)} run --cwd apps/desktop build }`,
      30 * 60_000,
    )
    if (out.exitCode !== 0) {
      throw new Error(
        `Building the desktop app in the VM failed:\n${(out.stdout + out.stderr).trim()}`,
      )
    }
    for (const line of out.stdout.trim().split('\n')) console.log(`  ${this.name}: ${line.trim()}`)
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
    await this.build(commit)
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
    await this.host.agent('/spawn', {
      key: this.name,
      command: [
        `${worktree}\\node_modules\\electron\\dist\\electron.exe`,
        `${worktree}\\apps\\desktop`,
      ],
      cwd: `${worktree}\\apps\\desktop`,
      env: {
        ...this.env(networkUrl),
        SIA_DAEMON_SCRIPT: `${worktree}\\apps\\cli\\src\\index.ts`,
        SIA_DAEMON_RUNTIME: GUEST.bun,
        ...this.appEnv,
      },
      log: `${this.dir}\\electron.log`,
    })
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
   * Opens the app's main window the way launching it again does: the second
   * copy hands over to the running one, which shows the window, and exits.
   * An app started with an account shows only its tray icon until asked.
   */
  async openWindow(): Promise<void> {
    if (!(await this.isRunning()))
      throw new Error(`${this.name} is not running, so it has no window to open`)
    await this.host.agent('/spawn', {
      key: `${this.name}:open`,
      command: [
        `${this.worktree}\\node_modules\\electron\\dist\\electron.exe`,
        `${this.worktree}\\apps\\desktop`,
      ],
      cwd: `${this.worktree}\\apps\\desktop`,
    })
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

  /** Deletes a file in the folder as File Explorer's Delete does, by moving it to the Recycle Bin. */
  async explorerRecycle(path: string): Promise<void> {
    const out = await this.host.agent<{ exitCode: number; stderr: string }>('/exec', {
      command: [
        'powershell.exe',
        '-NoProfile',
        '-Command',
        `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName Microsoft.VisualBasic
[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:SIM_FILE, 'OnlyErrorDialogs', 'SendToRecycleBin')`,
      ],
      env: { SIM_FILE: this.explorerPath(path) },
    })
    if (out.exitCode !== 0) {
      throw new Error(`Moving ${path} to the Recycle Bin failed: ${out.stderr.trim()}`)
    }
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
   */
  async waitForFolder(served: number, timeoutMs = 60_000): Promise<void> {
    await waitFor(
      `${this.name}'s File Explorer folder`,
      async () =>
        (await this.call('settings.getMount')) !== null && (await this.servings()) > served,
      { timeoutMs, intervalMs: 500 },
    )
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
