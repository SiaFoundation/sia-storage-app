/*
 * Application lifecycle.
 *
 * The app is tray-resident. Quitting is the tray's Quit item or Cmd-Q, and
 * nothing else: closing every window is not a reason to quit, so both routes go
 * through `beginQuit` first and the window close handler stops intercepting.
 *
 * Electron holds no library logic, no database handle and no file bytes. It
 * attaches to the daemon, brings the OS mount up, and relays calls.
 */

import { app, shell } from 'electron'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { registerBridge } from './bridge'
import { type DesktopConfig, desktopConfig } from './config'
import { buildVariant, dataDir } from './paths'
import { Daemon, type DaemonIdentity, type DaemonSpawn, expectedDaemonBuild } from './daemon'
import { forcedResetPending } from './forcedReset'
import { confirmSignOut, warnWipeBlocked, wipeLibrary } from './signout'
import { log } from './log'
import { showMessageBox } from './messageBox'
import {
  createLoginItem,
  electronLoginItemSystem,
  enabledByDefault,
  type LoginItem,
  readStartupApproval,
  relaunchArgs,
  wasOpenedAtLogin,
  windowsLaunch,
} from './loginItem'
import { endpointMarker } from '@siastorage/core/lib/ipcEndpoint'
import {
  copyTerms,
  createPlatformIntegration,
  loginItemSettingsUrl,
  windowChrome,
} from './platform'
import type { ShellConfig, StopOptions } from './platform/types'
import { folderFor, providerScriptPath, removeFolder } from './platform/win32'
import { createRemount } from './remount'
import { createSignedInFolder, type SignedInFolder } from './signedInFolder'
import { call, DaemonStream } from './rpc'
import { receiveShareRequest } from './share'
import {
  copyRemover,
  removePackageLaterScript,
  runOutlivingRun,
  runSquirrelEvent,
  runToExit,
  squirrelEvent,
  squirrelInstall,
} from './squirrel'
import { createTray, destroyTray } from './tray'
import { startUpdates } from './updates'
import { beginQuit, broadcast, showMainWindow } from './windows'

/**
 * The daemon runtime and script sit beside the app directory the packaging
 * script writes, so the parent of `getAppPath()` is already the directory that
 * holds them. Both env vars override, which is how a checkout runs against an
 * installed build.
 */
const BUNDLED = dirname(app.getAppPath())

const daemonRuntime = (config: DesktopConfig) =>
  process.env.SIA_DAEMON_RUNTIME ?? join(BUNDLED, config.daemonRuntime ?? 'bun')

const terms = copyTerms()

/** Where Squirrel installed this copy, or null for a copy it did not install. */
const installed = process.platform === 'win32' ? squirrelInstall(process.execPath) : null

// Notifications are attributed to the Start menu shortcut carrying this id,
// which Squirrel creates with it, and the login item's Run entry is named by it.
const appUserModelId = desktopConfig().appUserModelId
if (process.platform === 'win32' && appUserModelId) app.setAppUserModelId(appUserModelId)

/**
 * Null on Windows for a build whose packaging named no AppUserModelID, since
 * Electron reads the Run entry back by that id.
 */
function loginItemSystem(settingsUrl: string) {
  const openSettings = () =>
    void shell
      .openExternal(settingsUrl)
      .catch((e) => log.error('login_item', 'settings_not_opened', { error: e as Error }))
  if (process.platform !== 'win32')
    return electronLoginItemSystem(process.platform, app, openSettings)
  if (!appUserModelId) return null
  return electronLoginItemSystem(process.platform, app, openSettings, {
    launch: windowsLaunch(installed?.launcher ?? process.execPath, appUserModelId),
    readApproval: readStartupApproval,
  })
}

/**
 * Null in a run from source, which would register Electron's own binary
 * rather than an app bundle, and on a platform that names no settings page
 * for login items.
 */
function createAppLoginItem(): LoginItem | null {
  const settingsUrl = loginItemSettingsUrl()
  const system = settingsUrl && app.isPackaged ? loginItemSystem(settingsUrl) : null
  if (!system) return null
  return createLoginItem({
    system,
    enableByDefault: enabledByDefault(buildVariant()),
    choiceFile: join(app.getPath('userData'), 'open-at-login.json'),
  })
}

/**
 * Does what Squirrel started this process for, which is never to run the app.
 * Squirrel has stopped whatever ran from the install before an uninstall
 * starts this, and the uninstall has the provider remove the File Explorer
 * folder last, as signing out does.
 */
async function handleSquirrelEvent(
  event: NonNullable<ReturnType<typeof squirrelEvent>>,
): Promise<void> {
  if (!installed) {
    log.error('squirrel', 'not_installed', { event, execPath: process.execPath })
    return
  }
  const config = desktopConfig()
  const settingsUrl = loginItemSettingsUrl()
  const runtime = daemonRuntime(config)
  const script = providerScriptPath(app.getAppPath(), config.provider)
  const folder = folderFor(config)
  // In the temporary folder, since Squirrel stops every process started from
  // a path beginning with the package folder's, and deletes that folder.
  const copyDir = join(tmpdir(), `${basename(installed.root)}-remover`)
  const remover = {
    dir: copyDir,
    runtime: join(copyDir, basename(runtime)),
    script: join(copyDir, basename(script)),
    folder,
    mountId: config.domainId,
    dataDir: dataDir(),
  }
  // SIA_DATA_DIR set for the uninstall can name a folder holding more
  // than the library, so that one is kept.
  const later = removePackageLaterScript(installed.root, {
    alsoRemove: [app.getPath('userData')],
    removeIfEmpty: [folder],
    library: process.env.SIA_DATA_DIR ? undefined : { path: dataDir(), folder },
    remover,
  })
  await runSquirrelEvent(event, installed, {
    update: (args) => runToExit(installed.updateExe, args),
    removeLoginItem: () => {
      if (settingsUrl) loginItemSystem(settingsUrl)?.set(false)
    },
    removeFolder: () =>
      removeFolder(
        {
          shellSocket: createPlatformIntegration().shellPaths(config).shellSocket,
          runtime,
          domainId: config.domainId,
          displayName: config.displayName,
        },
        Math.max(MIN_REMOVE_MS, UNINSTALL_DEADLINE_MS - process.uptime() * 1000),
      ),
    removePackageLater: async () => {
      if (!later) return
      await runOutlivingRun(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', later])
      log.info('squirrel', 'cleanup_handoff_exited', {
        uptimeMs: Math.round(process.uptime() * 1000),
      })
    },
    copyRemover: async () => {
      if (later) await copyRemover(runtime, script, copyDir)
    },
  })
}

/**
 * Squirrel kills the uninstall run 10 seconds after starting it. The folder's
 * removal is ended once it goes quiet for what is left of the first 9 of
 * those, counted from this process's start, which Electron's own startup and
 * the steps before it have used part of, so the run has a second to end the
 * provider and exit on its own. A removal that keeps printing runs until
 * Squirrel's kill, and leaves its record in the folder for the copy
 * `copyRemover` makes to go on from.
 */
const UNINSTALL_DEADLINE_MS = 9_000
const MIN_REMOVE_MS = 1_000

// Sim drives the windows over Chromium's debugging port. It is read from the
// environment, not a launch argument, because the daemon reopens a closed app
// for a Finder share with `open`, which passes on the environment and no
// arguments. Only the dev and test builds open the port, so a variant added
// later stays closed until it is listed here.
const simDebugPort = process.env.SIA_SIM_DEBUG_PORT
if (simDebugPort && ['dev', 'test'].includes(buildVariant())) {
  app.commandLine.appendSwitch('remote-debugging-port', simDebugPort)
}

/**
 * Asks before stopping a daemon the app cannot vouch for. It may be someone's
 * terminal session, but leaving it means this app talks to code it was not
 * built with.
 */
async function confirmRestartDaemon(running: DaemonIdentity | null): Promise<boolean> {
  // Startup waits on the answer, and the app has no window in front, so the
  // alert is brought forward with it rather than opening behind another app.
  app.focus({ steal: true })
  const { response } = await showMessageBox(desktopConfig().displayName, {
    type: 'warning',
    buttons: ['Restart', 'Not Now'],
    defaultId: 0,
    cancelId: 1,
    message: 'Restart the Sia background service?',
    detail: running
      ? `A Sia background service started from the command line is running build ${running.build ?? running.version}, which is not this app's. Restarting it stops that service and starts this app's own. Uploads that were in progress carry on afterwards.`
      : "A Sia background service is running that this version of Sia Storage cannot identify, most likely one left by an earlier version. Restarting it stops that service and starts this app's own. Uploads that were in progress carry on afterwards.",
  })
  return response === 0
}

const squirrel = process.platform === 'win32' ? squirrelEvent(process.argv) : null

if (squirrel) {
  void handleSquirrelEvent(squirrel)
    .catch((e) => log.error('squirrel', 'event_failed', { event: squirrel, error: e as Error }))
    .finally(() => app.exit(0))
} else if (!app.requestSingleInstanceLock()) {
  // A second copy would fight the first for the daemon and the tray.
  app.quit()
} else {
  const platform = createPlatformIntegration()
  const chrome = windowChrome()
  const daemon = new Daemon()
  const loginItem = createAppLoginItem()
  let changes: DaemonStream | null = null
  let spawn: DaemonSpawn | null = null
  /** The file manager folder this app serves, set at startup. Sign-out removes it by this. */
  let folderConfig: ShellConfig | null = null
  /**
   * A launch with no account removes the folder an earlier launch left: an
   * empty one an earlier build registered while signed out, or on Windows
   * one whose sign-out teardown waited on a file a program held open.
   */
  let folder: SignedInFolder | null = null
  let quitting: Promise<void> | null = null

  /**
   * Tells the daemon which mount its library is shown in, and what its
   * adapter needs to reach the system about it, once the mount comes up and
   * on every connect after. A call that fails keeps the last one recorded.
   * Without it the daemon keeps no record of what the file manager holds.
   */
  async function recordMount(): Promise<void> {
    const mount = platform.mount()
    if (!mount) return
    try {
      await call('ds:settings:setMount', [mount])
    } catch (e) {
      log.error('mount', 'mount_not_recorded', { error: e as Error })
    }
  }

  // Both can arrive before `whenReady` resolves, and a BrowserWindow built then
  // throws, so each waits rather than assuming the app is already up.
  app.on('second-instance', () => void app.whenReady().then(() => showMainWindow()))

  // Clicking one of the app's notifications sends this too, so it arrives
  // right after the update notification's click has begun an install.
  app.on('activate', () => void app.whenReady().then(() => showMainWindow()))

  // The tray is the app's home, so an empty window list is the resting state.
  // Present and empty on purpose: the default behaviour would quit.
  app.on('window-all-closed', () => {})

  /**
   * Quitting stops a daemon this app started, so the teardown has to finish
   * before the process does. `before-quit` cannot be awaited, so every pass cancels the quit
   * and the first one runs the work and exits by hand. Cancelling before the
   * guard rather than after is what stops a second gesture exiting mid-teardown.
   */
  app.on('before-quit', (event) => {
    event.preventDefault()
    if (quitting) return
    beginQuit()
    quitting = teardown()
      .catch((e) => log.error('app', 'shutdown_failed', { error: e as Error }))
      .finally(() => app.exit(0))
  })

  async function teardown(opts?: StopOptions): Promise<void> {
    changes?.stop()
    destroyTray()
    // On Windows the clear runs the provider's `remove`, which goes on after
    // the app exits and would race the next launch's provider, or a sign-out's
    // removal, on the same folder.
    await folder?.removal()
    // The mount goes first. Stopping the daemon while the domain is still up
    // would leave Finder holding a live folder over nothing.
    await platform.stop(opts)
    await daemon.stop()
  }

  /**
   * Relaunches rather than re-initialising in place: bringing the daemon, the
   * mount and the window back up against an empty library is what startup
   * already does, and a second path for it would only ever run here. Only
   * this app starts daemons and it is already quitting, so nothing acquires
   * the lock between the check and the wipe.
   */
  async function signOut(): Promise<void> {
    if (!(await confirmSignOut())) return
    beginQuit()
    // Assigned to `quitting` like the before-quit path: `reviveDaemon` checks
    // it, and a revive already awaiting its reachability probe would otherwise
    // resume mid-teardown and respawn the daemon while the wipe runs.
    quitting = teardown({ remove: true, config: folderConfig ?? undefined }).catch((e) =>
      log.error('app', 'sign_out_failed', { error: e as Error }),
    )
    await quitting
    // stop() leaves a daemon started from a terminal alone and can time out
    // on an owned one, and a wipe under a live daemon deletes the database it
    // is still writing.
    if (platform.status() !== 'absent' && platform.status() !== 'unsupported') {
      // The system's copy outlives the library, so wiping without taking the
      // folder away leaves this account's file names and downloaded contents
      // on the Mac with nothing left that explains where they came from.
      log.error('app', 'sign_out_mount_still_registered')
      await warnWipeBlocked(
        `The ${terms.fileManager} folder could not be removed. Sign out again in a moment.`,
      )
    } else if (await Daemon.isReachable()) {
      log.error('app', 'sign_out_daemon_still_up')
      await warnWipeBlocked('A Sia daemon still holds the library. Stop it, then sign out again.')
    } else if (!(await Daemon.lockReleased(5_000))) {
      // Bounded, so a hung daemon fails the wipe rather than the app. A lock
      // left by a crash does not count, and the wipe removes the stale file.
      log.error('app', 'sign_out_daemon_still_closing')
      await warnWipeBlocked('The daemon is still shutting down. Sign out again in a moment.')
    } else {
      try {
        wipeLibrary()
      } catch (e) {
        log.error('app', 'wipe_failed', { error: e as Error })
        await warnWipeBlocked('Clearing the local library failed. Open Logs, then sign out again.')
      }
    }
    app.relaunch({ args: relaunchArgs(process.argv) })
    app.exit(0)
  }

  /**
   * Brings the daemon back if it dies while the app is up.
   *
   * The app owns the daemon's lifetime, so an app running over a dead daemon is
   * a state to leave rather than to report. Restarts are capped: a daemon that
   * cannot stay up is a fault to surface, not to retry forever.
   */
  const MAX_RESTARTS = 5
  const RESTART_WINDOW_MS = 60_000
  let restarts: number[] = []
  let reviving = false
  // The stream retries once a second whether or not anything listens, so the
  // give-up below would otherwise be logged that often, forever.
  let gaveUp = false

  async function reviveDaemon(): Promise<void> {
    // Called repeatedly for one outage, and attaching takes seconds, so without
    // this guard each call would count as a restart and trip the cap.
    if (quitting || reviving || !spawn) return
    // Same ownership rule `stop` follows. Otherwise `sia daemon stop` in a
    // terminal is undone by whichever app happens to be open.
    if (!daemon.owned) return
    reviving = true
    try {
      if (await Daemon.isReachable()) {
        // Recovered by some other route, so a later episode is a new one and
        // gets its own line rather than being swallowed by this flag.
        gaveUp = false
        return
      }
      const now = Date.now()
      restarts = restarts.filter((at) => now - at < RESTART_WINDOW_MS)
      if (restarts.length >= MAX_RESTARTS) {
        if (!gaveUp) {
          gaveUp = true
          log.error('daemon', 'gave_up_restarting')
        }
        return
      }
      // Reached once the window has rolled off enough restarts to try again.
      gaveUp = false
      restarts.push(now)
      // Re-checked past the awaits above: a teardown that began while this
      // was probing reachability must not have the daemon respawned under it.
      if (quitting) return
      log.info('daemon', 'restarting')
      log.info('daemon', 'attached', { state: await daemon.attach(spawn), owned: daemon.owned })
    } finally {
      reviving = false
    }
  }

  app.whenReady().then(async () => {
    // Tray-only until the user asks for a window: a dock tile with no window
    // behind it is worse than no tile.
    chrome.windowsHidden()
    chrome.applicationMenu()
    // Read here because on macOS Electron sets it from the launch event.
    const openedAtLogin = wasOpenedAtLogin(process.platform, app, process.argv)

    let trayUp = false

    // Startup is the one place a failure leaves a running process with nothing
    // working and no window to report it in, so each step says what it did.
    try {
      registerBridge(platform, loginItem, () => void signOut())
      createTray()
      trayUp = true
      log.info('app', 'tray_ready')

      // The sandboxed extension can only reach a socket inside its own
      // container, so that path is what the daemon has to be told to serve.
      const config = desktopConfig()
      // Ahead of the daemon and Finder steps, so a release whose startup fails
      // in one of them can still update itself to one that does not. On
      // Windows only a copy Squirrel installed has the Update.exe that updates.
      if (process.platform !== 'win32' || installed) {
        startUpdates(config, (state) => broadcast('update', state))
      }
      const { shellSocket, handoffDir } = platform.shellPaths(config)
      spawn = {
        runtime: daemonRuntime(config),
        script: process.env.SIA_DAEMON_SCRIPT ?? join(BUNDLED, 'daemon.js'),
        shellSocket,
        handoffDir,
      }
      const shell = {
        shellSocket,
        runtime: spawn.runtime,
        domainId: config.domainId,
        displayName: config.displayName,
      }
      folderConfig = shell
      // A source build and an installed one each pick these for themselves, so
      // a mismatch here is how the extension ends up served by the wrong daemon.
      log.info('app', 'library', { path: dataDir() })
      if (shellSocket) log.info('app', 'serving_extension', { container: dirname(shellSocket) })
      // Before the reset check below: a daemon from another build is stopped
      // here, and the bundled one that replaces it is what may rebuild.
      await daemon.reconcile(expectedDaemonBuild(config), confirmRestartDaemon)
      // The replace can wait 30 seconds, and a quit in that time must not be
      // followed by `attach` starting a daemon that outlives it.
      if (quitting) return
      // A daemon starting on a new reset nonce rebuilds the library. One that
      // is already up keeps its library, and its folder with it. A daemon the
      // CLI started has already rebuilt by the time the app attaches, so its
      // Finder copy is not discarded here.
      if (!(await Daemon.isReachable()) && (await forcedResetPending())) {
        const discarded = await platform.discard(config.domainId)
        log.info('app', 'forced_reset', { folderDiscarded: discarded })
      }
      const hadSocket = shellSocket !== undefined && existsSync(endpointMarker(shellSocket))
      const attached = await daemon.attach(spawn)
      log.info('daemon', 'attached', { state: attached, owned: daemon.owned })
      // A socket file is normal on relaunch, when the daemon from the last
      // launch still answers it. A socket nothing answers is left over from a
      // crash or belongs to another data directory, and the extension hangs
      // on it.
      if (hadSocket && attached === 'unreachable') {
        log.error('app', 'stale_provider_socket', { socket: shellSocket })
      }
      const accountState = () => Daemon.awaitAccountState(() => quitting !== null || gaveUp)
      const signedInFolder = createSignedInFolder({
        platform,
        shell,
        quitting: () => quitting !== null,
        accountState,
        onStarted: recordMount,
      })
      folder = signedInFolder
      // Sign-out relaunches into this path. Without the check the user lands
      // at a bare menu bar and has to find the tray icon to reach sign-in. A
      // login launch with no account stays in the menu bar rather than put
      // sign-in in front of the user at every login. A daemon still migrating
      // its database or reaching the indexer after an update is not listening
      // yet, so this waits for its answer rather than reading the silence as
      // no account, which would open sign-in over a signed-in library. It
      // ends without an answer only on quit, or when the app gives up
      // restarting a daemon that keeps dying, and the window then opens on
      // the status view, which says it is not running.
      void accountState().then((has) => {
        if (has === true) void signedInFolder.start()
        if (has === false) signedInFolder.clear()
        if (has !== true && !quitting && !openedAtLogin) showMainWindow()
      })

      // Without it a daemon that crashed and was revived leaves Finder saying
      // "Sia Storage isn't running" over a working daemon until the next launch.
      let daemonWentAway = false
      const remount = createRemount(
        () =>
          platform
            .start(shell, { retryFailed: true })
            .then(() => {
              // `start` reports a register that never took as the error state
              // rather than throwing, and the window shows the folder as not
              // connected. One the helper failed over a registered domain keeps
              // it, and darwin logs that as `register_kept`.
              const state = platform.status()
              if (state === 'error') log.error('mount', 'remount_failed', { state })
              else log.info('mount', 'remount_done', { state })
            })
            .catch((e) => log.error('mount', 'remount_failed', { error: e as Error })),
        () => quitting !== null,
      )

      changes = new DaemonStream(
        (event) => {
          broadcast('change', event)
          // A sign-in is a connection change, and the first one on this Mac
          // is when the login item default applies.
          if (event.scope === 'connection') {
            void loginItem?.applyDefault(Daemon.hasAccount)
            signedInFolder.startIfSignedIn()
          }
        },
        (message) => broadcast('cache', message),
        () => {
          // The window has no other way to learn the daemon went: its reads
          // keep answering from cache, and no change signal is coming.
          broadcast('change', { event: 'change', scope: 'connection' })
          daemonWentAway = true
          void reviveDaemon()
        },
        () => {
          // Checked once the stream has sent its subscribe, not at startup,
          // where a sign-in finishing before the stream subscribed sent its
          // connection event to no one.
          void loginItem?.applyDefault(Daemon.hasAccount)
          signedInFolder.startIfSignedIn()
          // Every connect, the first included. The popover polls on this scope
          // for the extension's warm pass, which a daemon coming back starts,
          // and the window asks again whether there is an account, since what
          // it read before may have been read while the daemon could not
          // answer, and a daemon that came up before the stream first tried it
          // shows no drop.
          broadcast('change', { event: 'change', scope: 'connection' })
          // Recorded on every connect: at launch the daemon can still be
          // migrating after an update and miss the first call, and a daemon
          // restarted under a new library has none recorded. A daemon that
          // went away gets the folder registered again first, since the
          // register leaves no mount to record while it runs. A launch with
          // no account has started no folder to register.
          if (daemonWentAway) {
            daemonWentAway = false
            void signedInFolder.registered().then(async (up) => {
              if (up) await remount().then(recordMount)
            })
          } else {
            void recordMount()
          }
        },
        (fileIds) => void app.whenReady().then(() => receiveShareRequest(fileIds)),
      )
      changes.start()
      log.info('app', 'subscribed')
    } catch (e) {
      const err = e as Error
      // The formatter keeps an Error to name and message, and here the stack
      // is the diagnostic: it names the startup step that threw. Flattened,
      // because the plain log format is one line per entry.
      log.error('app', 'startup_failed', {
        error: err,
        stack: (err.stack ?? '')
          .split('\n')
          .map((frame) => frame.trim())
          .join(' | '),
      })
      // The tray carries the only Quit, so failing before it exists leaves a
      // process with no window and no icon that can only be force-quit.
      if (!trayUp) app.exit(1)
    }
  })
}
