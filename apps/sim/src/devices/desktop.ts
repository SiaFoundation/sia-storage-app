/**
 * A device that is the installed desktop app on this Mac: the Electron app,
 * the daemon it starts, and the File Provider extension behind its Finder
 * folder. The daemon is the CLI's, so every call, query and log a CLI device
 * has works the same here. `finder*` acts on the Finder folder with ordinary
 * file operations, which go through macOS's File Provider framework to the
 * Swift extension and on to the daemon, the path a person's Finder takes and
 * one no other device runs.
 *
 * It launches the build context `SIM_DESKTOP_CONTEXT` names, `test` unless set,
 * installed by `bun run desktop:package test`. That build has bundle ids of its
 * own, so resetting its Finder folder never touches a build someone is using.
 * The daemon runs from source, so a TypeScript change needs no repackaging. A
 * change to the Electron main process or the extension needs the package
 * command again.
 *
 * A build has one Finder folder per Mac, so one desktop device runs at a time
 * across every checkout, under the lease in desktop-lock.ts.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { sendIpcCommand } from '@siastorage/node-adapters/ipc'
import { allowDatalessDownloads } from '../dataless'
import { desktopHold, leaseHolder, releaseLease, takeLease } from '../desktop-lock'
import { readDaemonPid } from '@siastorage/node-adapters/lock'
import { freePort, isCliDaemon } from '../process'
import { REPO_ROOT } from '../session'
import { waitFor } from '../wait'
import { CLI_ENTRY, CliDevice } from './cli'
import { DesktopUi } from './desktop-ui'

export type DesktopIdentity = {
  context: string
  appName: string
  domainId: string
  domainDisplay: string
  appPath: string
  /**
   * Where the File Provider extension reaches the daemon, inside the
   * extension's container. Null for a context whose env names no extension.
   */
  providerSocket: string | null
  /** The File Provider extension's bundle id, which names its provider to `fileproviderctl`. */
  extensionBundleId: string | null
}

/** `KEY=value` lines, skipping comments and blanks, as the build's env files are written. */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
    if (match) values[match[1]] = match[2]
  }
  return values
}

/**
 * The builds a person uses day to day. A device quits its build and removes
 * that build's Finder folder, so pointing one at these would do that to the
 * person's own app.
 */
const PERSONAL_CONTEXTS = ['prod', 'beta']

/**
 * The identity a build context installs under, read from the same env files
 * packaging reads, the gitignored `<context>.env` over the committed example.
 * `local` false reads the example alone, as a build in the Windows VM does,
 * since the checkout sim sends there carries no gitignored file.
 */
export function desktopIdentity(
  context = process.env.SIM_DESKTOP_CONTEXT ?? 'test',
  envDir = join(REPO_ROOT, 'apps/desktop/env'),
  local = true,
): DesktopIdentity {
  if (PERSONAL_CONTEXTS.includes(context)) {
    throw new Error(
      `SIM_DESKTOP_CONTEXT=${context} would quit that build and remove its Finder folder. Use test or dev.`,
    )
  }
  const example = join(envDir, `${context}.example.env`)
  if (!existsSync(example)) throw new Error(`No desktop build context named ${context}`)
  const localFile = join(envDir, `${context}.env`)
  const values = {
    ...parseEnvFile(readFileSync(example, 'utf8')),
    ...(local && existsSync(localFile) ? parseEnvFile(readFileSync(localFile, 'utf8')) : {}),
  }
  return {
    context,
    appName: values.SIA_APP_NAME,
    domainId: values.SIA_DOMAIN_ID,
    domainDisplay: values.SIA_DOMAIN_DISPLAY,
    appPath: join('/Applications', `${values.SIA_APP_NAME}.app`),
    providerSocket: values.SIA_EXT_BUNDLE_ID
      ? join(homedir(), 'Library', 'Containers', values.SIA_EXT_BUNDLE_ID, 'Data', 'provider.sock')
      : null,
    extensionBundleId: values.SIA_EXT_BUNDLE_ID || null,
  }
}

/** Why no desktop device can run on this machine, or null when one can. */
export function desktopUnavailable(identity = desktopIdentity()): string | null {
  if (process.platform !== 'darwin') return 'Desktop devices run only on macOS.'
  if (!existsSync(identity.appPath)) {
    return `${identity.appName} is not installed. Run \`bun run desktop:package ${identity.context}\` once.`
  }
  return null
}

/**
 * Why a device's Finder folder did not open, from what the app logged in this
 * launch. The app logs `register_did_not_stick` when every register it made
 * reported success and macOS still did not list the domain, and
 * `agent_failed` from the `mount` scope when its domain helper failed to
 * register or to list the domains. With
 * neither, it can be the extension switched off in System Settings, which the
 * app cannot see.
 */
export function folderTimeoutMessage(appName: string, appLog: string, dataDir: string): string {
  const log = join(dataDir, 'desktop.log')
  if (appLog.includes('[mount] register_did_not_stick')) {
    return `${appName} registered its Finder folder and macOS did not keep it (register_did_not_stick in ${log}), so the folder in ~/Library/CloudStorage is left from before and nothing serves it.`
  }
  const failed = appLog.split('\n').find((line) => line.includes('[mount] agent_failed'))
  if (failed) {
    const reason = failed.slice(failed.indexOf('agent_failed') + 'agent_failed'.length).trim()
    return `${appName}'s Finder domain helper failed while bringing the folder up: ${reason}`
  }
  return `${appName}'s Finder folder did not open within 20 s. Either macOS has not switched it on, in which case turn on ${appName} under File Providers in System Settings, General, Login Items & Extensions and start the device again, or the app is not serving it, which ${log} shows.`
}

/**
 * The Finder folder, found as the desktop app finds it. The system names it
 * `<app>-<domain display name>` with the whitespace stripped from both, and
 * puts a folder it preserved when a domain was removed beside it with a date
 * appended, which the suffix match leaves out.
 */
export function findMount(
  domainDisplay: string,
  root = join(homedir(), 'Library', 'CloudStorage'),
): string | null {
  const suffix = `-${domainDisplay.replace(/\s+/g, '')}`
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return null
  }
  const entry = entries.find((e) => e.endsWith(suffix))
  return entry ? join(root, entry) : null
}

function agentPath(identity: DesktopIdentity): string {
  return join(
    identity.appPath,
    'Contents',
    'Helpers',
    'SiaDomainAgent.app',
    'Contents',
    'MacOS',
    'SiaDomainAgent',
  )
}

type AgentResult = { ok: boolean; domains?: string[]; message?: string; preserved?: string }

/** Runs the app's domain helper, which answers one line of JSON. */
function runAgent(identity: DesktopIdentity, args: string[]): AgentResult {
  const out = Bun.spawnSync([agentPath(identity), ...args], { timeout: 30_000 })
  try {
    return JSON.parse(out.stdout.toString().trim()) as AgentResult
  } catch {
    throw new Error(
      `SiaDomainAgent ${args[0]} failed: ${out.stderr.toString().trim().slice(0, 300)}`,
    )
  }
}

/**
 * Removes the build's Finder folder, and with it everything the system cached
 * for it. When the folder holds changes the extension has not synced, macOS
 * keeps them in a dated folder beside it and the agent returns that path. A
 * device's folder holds only test data, so that copy is deleted as well, or
 * each reset would leave one in ~/Library/CloudStorage.
 */
function removeDomain(identity: DesktopIdentity): void {
  if (!runAgent(identity, ['list']).domains?.includes(identity.domainId)) return
  const result = runAgent(identity, ['unregister', identity.domainId])
  if (!result.ok) throw new Error(`Could not remove the ${identity.domainDisplay} Finder folder`)
  if (!result.preserved) return
  // The path comes from the agent's output, so it is deleted only if it names
  // the dated copy beside the Finder folder, never another directory.
  if (!isPreservedCopy(result.preserved, identity.domainDisplay)) {
    throw new Error(
      `Refusing to delete ${result.preserved}, which is not a preserved Finder folder`,
    )
  }
  rmSync(result.preserved, { recursive: true, force: true })
}

/**
 * Takes the build off the apps macOS opens at login, which a scenario that
 * turns the app's switch on and stops partway would otherwise leave behind,
 * opening the test build at every login on this Mac. System Events removes an
 * item the app registered itself. With none to remove it exits with an error,
 * which is the usual case and is ignored.
 */
function removeLoginItem(identity: DesktopIdentity): void {
  Bun.spawnSync(
    [
      'osascript',
      '-e',
      `tell application "System Events" to delete login item "${identity.appName}"`,
    ],
    { timeout: 15_000 },
  )
}

/**
 * Whether `path` is the copy macOS keeps of a removed Finder folder: directly
 * in CloudStorage, named like the folder with a date in parentheses after it.
 */
export function isPreservedCopy(
  path: string,
  domainDisplay: string,
  root = join(homedir(), 'Library', 'CloudStorage'),
): boolean {
  return (
    dirname(path) === root && basename(path).includes(`-${domainDisplay.replace(/\s+/g, '')} (`)
  )
}

/**
 * Reads the disconnect reason from `fileproviderctl dump <provider>`, or null
 * when the provider's domain is listed with none. A dump that failed, or that
 * does not list the domain, throws: either would otherwise read as a
 * connected folder and pass a check it never made.
 *
 * The dump is already filtered to the provider, so a domain heading other
 * than `(default)` is its domain. The heading is matched rather than the
 * provider's name, which macOS can print redacted.
 */
export function folderDisconnectedReason(
  provider: string,
  stdout: string,
  exitCode: number,
  stderr = '',
): string | null {
  if (exitCode !== 0) {
    throw new Error(`fileproviderctl dump exited ${exitCode}: ${stderr.trim().slice(0, 200)}`)
  }
  // The provider's state lines are coloured even when not on a terminal.
  const text = stdout.replace(/\x1b\[[0-9;]*m/g, '')
  const headings = text.match(/^domain: .*$/gm) ?? []
  if (!headings.some((line) => !line.startsWith('domain: (default)'))) {
    // Redacted by macOS, and naming the domain only, so the headings are safe
    // to quote, and they show which format this macOS prints.
    const seen = headings.length ? headings.join(' | ') : 'no domain headings'
    throw new Error(`fileproviderctl dump lists no domain for ${provider} (${seen})`)
  }
  return /temporarily disconnected: ([^)\n]*)\)/.exec(text)?.[1] ?? null
}

/** Whether `pid` exists and is not a zombie waiting for its parent to reap it. */
function stillRunning(pid: number): boolean {
  const stat = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)])
    .stdout.toString()
    .trim()
  return stat !== '' && !stat.startsWith('Z')
}

function appPids(identity: DesktopIdentity): number[] {
  const out = Bun.spawnSync(['pgrep', '-f', `${identity.appPath}/Contents/MacOS/`])
  return out.stdout.toString().split('\n').filter(Boolean).map(Number)
}

/** Quits the app the way a person does, which also stops the daemon it started. */
async function quitApp(identity: DesktopIdentity): Promise<void> {
  if (appPids(identity).length === 0) return
  Bun.spawnSync(['osascript', '-e', `quit app "${identity.appName}"`], { timeout: 30_000 })
  await waitFor(`${identity.appName} to quit`, () => appPids(identity).length === 0, {
    timeoutMs: 30_000,
    intervalMs: 250,
  })
}

/**
 * Quits the build and removes its Finder folder when no session, run or
 * install holds it, which `prune --all` runs, and returns the app's name
 * when it did either.
 */
export async function release(): Promise<string[]> {
  if (process.platform !== 'darwin') return []
  const identity = desktopIdentity()
  if (!existsSync(identity.appPath) || leaseHolder(identity.context)) return []
  if (desktopHold(identity.context)) return []
  const running = appPids(identity).length > 0
  await quitApp(identity)
  const registered = runAgent(identity, ['list']).domains?.includes(identity.domainId) ?? false
  removeLoginItem(identity)
  removeDomain(identity)
  releaseLease(identity.context)
  return running || registered ? [identity.appName] : []
}

export type FinderState = {
  size: number
  /** `notDownloaded`, `downloaded` or `current`, as Finder's cloud badge shows it. */
  downloadStatus: string | null
  /** Whether Finder leaves the extension off the name it shows. */
  extensionHidden: boolean
  /** The Uniform Type Identifier Finder opens the file as, such as `public.png`. */
  contentType: string | null
  cloudOnly: boolean
}

/** What Quick Look's thumbnail service draws for a file. */
export type FinderThumbnail = {
  /**
   * `thumbnail` is a picture of the file's content, `icon` the generic icon
   * for its type, and `none` means the service gave nothing in 30 seconds.
   */
  kind: 'icon' | 'lowQuality' | 'thumbnail' | 'none'
  width: number
  height: number
}

/**
 * Has the system drop Finder's copy of a file, as Remove Download in Finder
 * or another app, or low disk space, does. The extension gets only
 * `materializedItemsDidChange`, which names no file, so the daemon learns
 * which file went by reading Finder's materialized set.
 */
const FINDER_EVICT_SCRIPT = String.raw`
ObjC.import('Foundation')
function run(argv) {
  const error = Ref()
  const url = $.NSURL.fileURLWithPath(argv[0])
  if (!$.NSFileManager.defaultManager.evictUbiquitousItemAtURLError(url, error)) {
    throw new Error(ObjC.unwrap(error[0].localizedDescription))
  }
  return 'ok'
}
`

// QLThumbnailGenerator is the service Finder draws its icons through, and for
// a cloud-only file it asks the File Provider extension rather than
// downloading. `qlmanage -t` does not: it reads the file, which downloads it.
// The completion arrives on the run loop, so the script spins it until then.
const FINDER_THUMBNAIL_SCRIPT = String.raw`
ObjC.import('Foundation')
ObjC.import('CoreGraphics')
ObjC.import('QuickLookThumbnailing')
function run(argv) {
  const request = $.QLThumbnailGenerationRequest.alloc.initWithFileAtURLSizeScaleRepresentationTypes(
    $.NSURL.fileURLWithPath(argv[0]), { width: 256, height: 256 }, 2, 0xffffffff)
  let out = null
  $.QLThumbnailGenerator.sharedGenerator.generateBestRepresentationForRequestCompletionHandler(
    request,
    (rep) => {
      const kinds = ['icon', 'lowQuality', 'thumbnail']
      out = rep && !rep.isNil()
        ? { kind: kinds[Number(rep.type)] || 'none', width: Number($.CGImageGetWidth(rep.CGImage)),
            height: Number($.CGImageGetHeight(rep.CGImage)) }
        : { kind: 'none', width: 0, height: 0 }
    })
  const deadline = Date.now() + 30000
  while (out === null && Date.now() < deadline) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05))
  }
  return JSON.stringify(out || { kind: 'none', width: 0, height: 0 })
}`

// `NSURLContentTypeKey` answers with a Swift UTType, which crashes the
// JavaScript bridge (osascript exits 133), so the type comes from
// `NSURLTypeIdentifierKey`, the same identifier as a string.
const FINDER_STATE_SCRIPT = String.raw`
ObjC.import('Foundation')
function run(argv) {
  const url = $.NSURL.fileURLWithPath(argv[0])
  const read = (key) => {
    const value = Ref()
    url.getResourceValueForKeyError(value, key, null)
    const v = value[0]
    return v === undefined || v.isNil() ? null : ObjC.unwrap(v.description)
  }
  const status = read($.NSURLUbiquitousItemDownloadingStatusKey)
  return JSON.stringify({
    size: Number(read($.NSURLFileSizeKey) || 0),
    downloadStatus: status
      ? status.replace('NSURLUbiquitousItemDownloadingStatus', '').replace(/^./, (c) => c.toLowerCase())
      : null,
    extensionHidden: read($.NSURLHasHiddenExtensionKey) === '1',
    contentType: read($.NSURLTypeIdentifierKey),
  })
}`

/**
 * The environment `open` launches the app with. `open` hands the app the
 * caller's environment, and a shell inside an Electron app, such as an
 * editor's or an agent app's terminal, carries ELECTRON_RUN_AS_NODE=1. With it
 * the app starts as plain Node and exits at once, with no window and no
 * daemon, and the device times out waiting for its socket.
 */
function openEnv(): Record<string, string | undefined> {
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
  return env
}

/** SF_DATALESS in `stat -f %f`: the file is a placeholder whose bytes are still in the cloud. */
const SF_DATALESS = 0x40000000

export class DesktopDevice extends CliDevice {
  override readonly kind = 'desktop' as const
  readonly identity = desktopIdentity()

  constructor(...args: ConstructorParameters<typeof CliDevice>) {
    super(...args)
    // Every command that acts on the Finder folder creates the device first,
    // so this covers `device download` and `device finder` as well as a run.
    allowDatalessDownloads()
  }

  /** What the app is launched with. The app hands it on to the daemon it starts. */
  private launchEnv(): Record<string, string> {
    return {
      SIA_DATA_DIR: this.paths.dataDir,
      SIA_TEST_MODE: '1',
      SIA_MOCK_NETWORK_URL: this.session.networkUrl(),
      SIA_SIM_DEVICE: this.name,
      SIA_DAEMON_SCRIPT: CLI_ENTRY,
      SIA_DAEMON_RUNTIME: process.execPath,
      NO_COLOR: '1',
      ...(this.session.state.fastTimers ? { EXPO_PUBLIC_SIM_FAST_TIMERS: '1' } : {}),
    }
  }

  override async start(): Promise<void> {
    const unavailable = desktopUnavailable(this.identity)
    if (unavailable) throw new Error(unavailable)
    await takeLease(this.identity.context, this.identity.appName, this.session.name)
    mkdirSync(this.paths.dataDir, { recursive: true })
    if (!this.signedOut && !existsSync(this.paths.secretsPath)) await this.mustCli('connect')
    await quitApp(this.identity)
    // The system keeps what it listed and downloaded for a Finder folder until
    // the folder is removed, so a device's first start begins from none of it.
    // A restart keeps the folder, as quitting and reopening the app does.
    if (!this.session.state.devices[this.name]?.prepared) {
      removeDomain(this.identity)
      await this.session.update((s) => {
        s.devices[this.name].prepared = true
      })
    }
    // Chromium's debugging port, which drives the windows. The app allows one
    // running copy, and a second launch hands its environment to nothing, so
    // the port goes on this launch, the first since the quit above. A copy the
    // daemon reopens for a Finder share inherits the same environment, and so
    // the same port.
    const debugPort = freePort()
    await this.session.update((s) => {
      s.devices[this.name].debugPort = debugPort
    })
    const env = { ...this.launchEnv(), SIA_SIM_DEBUG_PORT: String(debugPort) }
    const flags = Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`])
    const logStart = this.appLogSize()
    const opened = Bun.spawnSync(['open', ...flags, this.identity.appPath], { env: openEnv() })
    if (opened.exitCode !== 0) {
      throw new Error(`open ${this.identity.appName} failed: ${opened.stderr.toString().trim()}`)
    }
    await waitFor(`${this.name} daemon to answer`, () => this.ping(), { timeoutMs: 60_000 })
    // The app adds its Finder folder only once it has an account.
    if (!existsSync(this.paths.secretsPath)) return
    const mount = await waitFor(
      `${this.name}'s Finder folder`,
      () => findMount(this.identity.domainDisplay),
      { timeoutMs: 60_000, intervalMs: 500 },
    )
    // Listing the folder fails with ETIMEDOUT in two cases. macOS syncs an
    // extension's folder only once someone has switched the extension on in
    // System Settings, and until then fileproviderd answers "Sync is not
    // enabled". And a directory left from an earlier registration is found
    // above even when the app's own register did not take, with nothing
    // serving it.
    await waitFor(`${this.name}'s Finder folder to open`, () => readdir(mount).then(() => true), {
      timeoutMs: 20_000,
      intervalMs: 1000,
    }).catch((e: unknown) => {
      if (!String(e).includes('ETIMEDOUT')) throw e
      throw new Error(
        folderTimeoutMessage(this.identity.appName, this.appLogSince(logStart), this.paths.dataDir),
      )
    })
  }

  /** Whether the app's Finder folder is mounted. */
  hasFinderFolder(): boolean {
    return findMount(this.identity.domainDisplay) !== null
  }

  private appLogSize(): number {
    const file = join(this.paths.dataDir, 'desktop.log')
    return existsSync(file) ? statSync(file).size : 0
  }

  /** What the app logged from byte `start` of its log on, so a size taken
   *  before a launch scopes it to that launch. */
  private appLogSince(start: number): string {
    const file = join(this.paths.dataDir, 'desktop.log')
    if (!existsSync(file)) return ''
    return readFileSync(file).subarray(start).toString('utf8')
  }

  /**
   * Every checkout launches the same installed app, so quitting or killing it
   * while another session holds the lease would stop that session's device.
   */
  private holdsLease(): boolean {
    return leaseHolder(this.identity.context) === this.session.name
  }

  override async stop(): Promise<void> {
    if (this.holdsLease()) await quitApp(this.identity)
    await super.stop()
  }

  override async kill(): Promise<void> {
    if (this.holdsLease()) {
      for (const pid of appPids(this.identity)) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {}
      }
    }
    await super.kill()
  }

  override async isRunning(): Promise<boolean> {
    return appPids(this.identity).length > 0 && (await super.isRunning())
  }

  /**
   * Quits the app, removes its Finder folder and frees the build for the next
   * session, when this session holds the build.
   */
  async dispose(): Promise<void> {
    if (this.holdsLease()) {
      try {
        await this.stop().catch(() => {})
        removeLoginItem(this.identity)
        removeDomain(this.identity)
      } finally {
        releaseLease(this.identity.context)
      }
    }
    await this.session.update((s) => {
      delete s.devices[this.name].prepared
    })
  }

  /**
   * Whether the device was added to start with no account. Its daemon then
   * comes up disconnected and the app opens its window on sign-in, which a
   * scenario drives through `ui()`. Once it has signed in that way a restart
   * finds the account like any other device's.
   */
  get signedOut(): boolean {
    return this.session.state.devices[this.name]?.signedOut === true
  }

  /**
   * Kills the app's own processes and leaves its daemon running, as a crash
   * of the app would. Quitting the app the way a person does stops the daemon
   * too.
   */
  async killApp(): Promise<void> {
    for (const pid of appPids(this.identity)) process.kill(pid, 'SIGKILL')
    await waitFor(`${this.identity.appName} to exit`, () => appPids(this.identity).length === 0, {
      timeoutMs: 15_000,
      intervalMs: 250,
    })
  }

  /**
   * Kills the processes that run the app's window pages and leaves the app
   * running, as a renderer crash would. Returns how many it killed.
   */
  killRenderers(): number {
    const out = Bun.spawnSync([
      'pgrep',
      '-f',
      `${this.identity.appPath}/Contents/Frameworks/.*--type=renderer`,
    ])
    const pids = out.stdout.toString().split('\n').filter(Boolean).map(Number)
    for (const pid of pids) process.kill(pid, 'SIGKILL')
    return pids.length
  }

  /**
   * Stops the app's processes where they stand, so it cannot notice its
   * daemon going away or start another. Pair with `resumeApp`, in a
   * `finally`: a paused app cannot answer the quit that stopping the device
   * sends.
   */
  pauseApp(): void {
    for (const pid of appPids(this.identity)) process.kill(pid, 'SIGSTOP')
  }

  resumeApp(): void {
    for (const pid of appPids(this.identity)) process.kill(pid, 'SIGCONT')
  }

  /**
   * Kills the daemon alone and leaves the app running, as a daemon crash
   * would. The daemon is the app's child, so while the app is paused it stays
   * a zombie nobody reaps, and the wait ends once it stops running rather
   * than once its pid is gone.
   */
  async killDaemon(): Promise<void> {
    const pid = readDaemonPid(this.paths.pidPath)
    if (pid === null || !isCliDaemon(pid, this.paths.dataDir)) {
      throw new Error(`${this.name} has no daemon running to kill`)
    }
    process.kill(pid, 'SIGKILL')
    await waitFor(`${this.name} daemon to die`, () => !stillRunning(pid), {
      timeoutMs: 5_000,
      intervalMs: 100,
    })
  }

  /**
   * The reason the system shows at the top of the Finder folder while the
   * extension has it disconnected, or null while it is connected. Read from
   * `fileproviderd`, which keeps the state after the extension has exited.
   */
  async folderDisconnected(): Promise<string | null> {
    const provider = this.identity.extensionBundleId
    if (!provider) return null
    const dump = Bun.spawn(['fileproviderctl', 'dump', '-l', provider], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(dump.stdout).text(),
      new Response(dump.stderr).text(),
      dump.exited,
    ])
    return folderDisconnectedReason(provider, stdout, exitCode, stderr)
  }

  /**
   * Opens the app's main window the way launching the app again does, and
   * waits until it is on screen. An app started with an account shows no
   * window until asked, only its menu bar icon.
   */
  async openWindow(): Promise<void> {
    const opened = Bun.spawnSync(['open', this.identity.appPath], { env: openEnv() })
    if (opened.exitCode !== 0) {
      throw new Error(`open ${this.identity.appName} failed: ${opened.stderr.toString().trim()}`)
    }
    const ui = this.ui()
    await waitFor(`${this.name}'s window to open`, () => ui.isShowing('main'), {
      timeoutMs: 15_000,
      intervalMs: 250,
    })
  }

  /**
   * Opens the status popover by clicking the menu bar icon, and waits until it
   * is on screen. The popover hides when it loses focus, so it is opened right
   * before the step that reads it.
   */
  async openPopover(): Promise<void> {
    const ui = this.ui()
    if (await ui.isShowing('popover')) return
    ui.clickTray()
    await waitFor(`${this.name}'s popover to open`, () => ui.isShowing('popover'), {
      timeoutMs: 15_000,
      intervalMs: 250,
    })
  }

  /** The app's windows, menus and dialogs. */
  ui(): DesktopUi {
    const port = this.session.state.devices[this.name]?.debugPort
    if (!port) throw new Error(`${this.name} has not started, so its windows are not open`)
    return new DesktopUi(port, this.identity.appName)
  }

  /**
   * What macOS reports for a file in the Finder folder: its size, whether its
   * bytes are downloaded, whether Finder hides its extension, and the content
   * type Finder opens it as. Read through Foundation's URL resource values, the
   * same ones Finder reads, by `osascript`.
   */
  finderState(path: string): FinderState {
    const out = Bun.spawnSync(
      ['osascript', '-l', 'JavaScript', '-e', FINDER_STATE_SCRIPT, this.finderPath(path)],
      { timeout: 30_000 },
    )
    if (out.exitCode !== 0)
      throw new Error(`Reading ${path} in Finder failed: ${out.stderr.toString().trim()}`)
    return {
      ...(JSON.parse(out.stdout.toString()) as Omit<FinderState, 'cloudOnly'>),
      cloudOnly: this.isCloudOnly(path),
    }
  }

  /**
   * Downloads a cloud-only file in the Finder folder by reading it through
   * Finder, which is what opening it does. macOS serves File Provider item
   * calls such as a download request only to the app that contains the
   * extension, so the app's domain helper cannot make one.
   */
  async download(path: string): Promise<void> {
    await this.finderRead(path)
  }

  /**
   * An image of each open window's page, and the Finder folder's top level as
   * text: each entry with what Finder shows for it. A screenshot of Finder
   * itself would carry the person's sidebar and other folders, so there is none.
   * A signed-out app has no Finder folder, and so no listing.
   */
  async captureMore(dir: string): Promise<void> {
    const ui = this.ui()
    for (const window of await ui.windowNames().catch(() => [])) {
      await ui.capture(window, join(dir, `${window}.png`)).catch(() => {})
    }
    if (!this.hasFinderFolder()) return
    const entries = this.finderList().map((name) => {
      try {
        return { name, ...this.finderState(name) }
      } catch (e) {
        return { name, error: e instanceof Error ? e.message : String(e) }
      }
    })
    writeFileSync(join(dir, 'finder.json'), `${JSON.stringify(entries, null, 2)}\n`)
  }

  /** Brings the app's windows forward and opens its Finder folder in a Finder window. */
  async show(): Promise<string> {
    Bun.spawnSync(['open', this.identity.appPath], { env: openEnv() })
    Bun.spawnSync(['open', this.finderPath()])
    return `${this.identity.appName} is in front, and its Finder folder is open in Finder.`
  }

  /** The Finder folder, or a path inside it. */
  finderPath(path = ''): string {
    const mount = findMount(this.identity.domainDisplay)
    if (!mount) throw new Error(`${this.name} has no Finder folder`)
    return join(mount, path)
  }

  /**
   * Sends what Finder's Share Link action sends for these files, on the socket
   * the extension uses: their item ids, which are the files' stack ids. The
   * menu item itself belongs to Finder, which nothing here can click.
   */
  async finderShare(names: string[]): Promise<void> {
    const itemIds: string[] = []
    for (const name of names) {
      const [row] = await this.sql<{ stackId: string }>(
        `SELECT stackId FROM files WHERE name = ? AND kind = 'file' AND current = 1
           AND trashedAt IS NULL AND deletedAt IS NULL`,
        name,
      )
      if (!row) throw new Error(`No file named ${name} on ${this.name}`)
      itemIds.push(row.stackId)
    }
    const socket = this.identity.providerSocket
    if (!socket) throw new Error(`The ${this.identity.context} build context names no extension`)
    await sendIpcCommand(socket, 'share', { args: [itemIds] })
  }

  /**
   * Names in a Finder folder directory, without the dot files the system adds,
   * composed (NFC). The File Provider folder lists every name decomposed (NFD)
   * whatever form the library holds, so a raw listing never equals the names a
   * device stores.
   */
  finderList(dir = ''): string[] {
    return readdirSync(this.finderPath(dir))
      .filter((n) => !n.startsWith('.'))
      .map((n) => n.normalize('NFC'))
  }

  /** Reads a file through Finder, which downloads it first when it is still in the cloud. */
  finderRead(path: string, timeoutMs = 120_000): Promise<Uint8Array> {
    return readFile(this.finderPath(path), { signal: AbortSignal.timeout(timeoutMs) })
  }

  async finderWrite(path: string, bytes: Uint8Array): Promise<void> {
    const target = this.finderPath(path)
    mkdirSync(dirname(target), { recursive: true })
    await writeFile(target, bytes)
  }

  async finderRename(from: string, to: string): Promise<void> {
    await rename(this.finderPath(from), this.finderPath(to))
  }

  async finderRemove(path: string): Promise<void> {
    await rm(this.finderPath(path), { recursive: true })
  }

  /**
   * Asks Quick Look for a file's thumbnail the way Finder does. A cloud-only
   * file stays cloud-only: its thumbnail comes from the File Provider
   * extension.
   */
  finderThumbnail(path: string): FinderThumbnail {
    const out = Bun.spawnSync(
      ['osascript', '-l', 'JavaScript', '-e', FINDER_THUMBNAIL_SCRIPT, this.finderPath(path)],
      { timeout: 45_000 },
    )
    if (out.exitCode !== 0) {
      throw new Error(`Thumbnail of ${path} failed: ${out.stderr.toString().trim()}`)
    }
    return JSON.parse(out.stdout.toString()) as FinderThumbnail
  }

  /** Drops Finder's copy of a file the way the system does on its own, leaving it cloud-only. */
  finderEvict(path: string): void {
    const out = Bun.spawnSync(
      ['osascript', '-l', 'JavaScript', '-e', FINDER_EVICT_SCRIPT, this.finderPath(path)],
      { timeout: 45_000 },
    )
    if (out.exitCode !== 0) {
      throw new Error(`Evicting ${path} failed: ${out.stderr.toString().trim()}`)
    }
  }

  /** Whether a file in the Finder folder is a placeholder whose bytes have not been downloaded. */
  isCloudOnly(path: string): boolean {
    const out = Bun.spawnSync(['stat', '-f', '%f', this.finderPath(path)], { timeout: 30_000 })
    if (out.exitCode !== 0) {
      throw new Error(`stat ${path} in the Finder folder failed: ${out.stderr.toString().trim()}`)
    }
    return (Number(out.stdout.toString().trim()) & SF_DATALESS) !== 0
  }

  /** The extension's log for the last `minutes`, from the system log it writes to. */
  extensionLog(minutes = 5): string {
    const out = Bun.spawnSync(
      [
        'log',
        'show',
        '--last',
        `${minutes}m`,
        '--style',
        'compact',
        '--predicate',
        'subsystem == "sia.storage.fileprovider"',
      ],
      { timeout: 60_000 },
    )
    return out.stdout.toString()
  }

  /** The Electron app's own log, beside the daemon's in its data directory. */
  appLog(lines = 50): string {
    const file = join(this.paths.dataDir, 'desktop.log')
    if (!existsSync(file)) return ''
    return readFileSync(file, 'utf8')
      .split('\n')
      .slice(-lines - 1)
      .join('\n')
  }

  async preserve(dir: string): Promise<void> {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'extension.log'), this.extensionLog(15))
    writeFileSync(join(dir, 'desktop.log'), this.appLog(500))
  }
}
