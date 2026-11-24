import AsyncStorage from '@react-native-async-storage/async-storage'
import { getErrorMessage } from '@siastorage/core/lib/errors'
import { RESET_KEEP_KEYS } from '@siastorage/core/lib/forcedReset'
import { shutdownAllServiceIntervals } from '@siastorage/core/lib/serviceInterval'
import { activateSyncGate } from '@siastorage/core/services/syncDownEvents'
import { shutdownDbLogAppender } from '@siastorage/core/services/dbLogAppender'
import { applyLogContext } from '@siastorage/core/services/logContext'
import { shutdownRemoteLogShipper } from '@siastorage/core/services/remoteLogShipper'
import { logger } from '@siastorage/logger'
import { mutate } from 'swr'
import { removeFsStorageDirectory } from '../adapters/fsIO'
import { initializeDB, resetDb } from '../db'
import { removeImportStagingDirectory } from '../lib/importStaging'
import { app } from '../stores/appService'
import { resetFileSelection } from '../stores/fileSelection'
import { initLogger } from '../stores/logs'
import { reconnectIndexer, resetSdk } from '../stores/sdk'
import { initKeepAwake } from '../stores/settings'
import { closeShareLinkSheet } from '../stores/shareLinkSheet'
import { resetSheets } from '../stores/sheets'
import { ensureTempFsStorageDirectory, removeTempFsStorageDirectory } from '../stores/tempFs'
import { resetViewSettings } from '../stores/viewSettings'
import { initBackgroundTasks } from './backgroundTasks'
import { initDbOptimize } from './dbOptimize'
import { recordForcedReset, resolveForcedReset } from './forcedReset'
import { runFsEvictionScanner, stopFsEvictionScanner } from './fsEvictionScanner'
import { scheduleFsOrphanScanner, stopFsOrphanScanner } from './fsOrphanScanner'
import { initAutoKeepAwake } from './autoKeepAwake'
import { initImportScanner } from './importScanner'
import { initLogRotation } from './logRotation'
import { initPerfMonitor } from './perfMonitor'
import { maybePruneSlabs, resetPruneThrottle } from './pruneSlabs'
import { initScreenDim, shutdownScreenDim } from './screenDim'
import { initShareLinks } from './shareLinks'
import { initSuspensionManager, teardownSuspensionManager } from './suspension'
import { initSyncDownEvents, triggerSyncDownEvents } from './syncDownEvents'
import { initSyncNewPhotos } from './syncNewPhotos'
import {
  initUploadForegroundService,
  shutdownUploadForegroundService,
} from './uploadForegroundService'
import { resetPhotosArchiveCursor } from './syncPhotosArchive'
import { initSyncUpMetadata } from './syncUpMetadata'
import { initThumbnailScanner } from './thumbnailScanner'
import { getUploadManager } from './uploader'

export async function initApp(): Promise<void> {
  // Attach the AppState listener first so foreground/background
  // transitions during init are observed. Idempotent; safe to call on
  // re-init from a forced reset / OnboardingFinishedScreen. The suspension
  // manager's suspendBlocker hook declines to suspend while isInitializing,
  // so an early 'background' event during init doesn't race the
  // cleanup/services steps.
  initSuspensionManager()

  // Tag every subsequent log with device + account before any subsystem
  // fires. Reading both here means initApp called after sign-in (e.g., from
  // OnboardingFinishedScreen) lands on the right context instead of wiping
  // the account just-set by refreshLogAccount.
  const [deviceId, mnemonicHash] = await Promise.all([
    app().settings.getDeviceId(),
    app().auth.getMnemonicHash(),
  ])
  applyLogContext(deviceId, mnemonicHash)

  const hasOnboarded = await app().settings.getHasOnboarded()

  // Before the database opens: a reset drops the file, re-migrates, and
  // re-enters initApp itself.
  const forcedReset = await resolveForcedReset(hasOnboarded)
  if (forcedReset === 'reset') {
    await resetLocalDataAndResync()
    return
  }
  if (forcedReset === 'record') {
    await recordForcedReset()
  }

  startInitState()

  const steps: StepDefinition[] = [
    {
      id: 'prepare',
      label: 'Starting application',
      message: 'Initializing...',
      runner: async () => {
        await app().fs.ensureStorageDirectory()
        await ensureTempFsStorageDirectory()
        await initKeepAwake()
        initAutoKeepAwake()
        initScreenDim()
        await app().downloads.restoreMaxSlots()
      },
    },
    {
      id: 'migrations',
      label: 'Initializing database',
      message: 'Updating schema...',
      runner: async (updateDetail) => {
        await initializeDB({
          onProgress: (event) => {
            updateDetail(event.message)
          },
        })
        await app().optimize()
        await initLogger()
      },
    },
  ]

  if (hasOnboarded) {
    steps.push({
      id: 'connect',
      label: 'Sia network',
      message: 'Connecting to the Sia network...',
      runner: async () => {
        await reconnectIndexer()
      },
    })

    steps.push({
      id: 'cleanup',
      label: 'Local storage',
      message: 'Tidying up your cache...',
      runner: async () => {
        await app().files.autoPurgeWithCleanup()
        await runFsEvictionScanner()
      },
    })

    steps.push({
      id: 'services',
      label: 'Starting background services',
      message: 'Launching background services...',
      runner: async () => {
        initDbOptimize()
        await activateSyncGate(app())
        initImportScanner()
        initSyncDownEvents()
        triggerSyncDownEvents()
        initSyncNewPhotos()
        initBackgroundTasks()
        initSyncUpMetadata()
        initShareLinks()
        initUploadForegroundService()
        initThumbnailScanner()
        void maybePruneSlabs()
        scheduleFsOrphanScanner()
      },
    })
  }

  steps.push({
    id: 'monitoring',
    label: 'Starting monitoring',
    message: 'Launching monitoring...',
    runner: async () => {
      initPerfMonitor()
      await initLogRotation()
    },
  })

  const success = await runSteps(steps)
  if (success) {
    endInitState()
  }
}

async function cancelAllTransfers() {
  const manager = getUploadManager()
  if (manager) await manager.shutdown()
  app().uploads.clear()
  await app().downloads.cancelAll()
}

export async function shutdownApp() {
  await shutdownUploadForegroundService()
  teardownSuspensionManager()
  shutdownScreenDim()
  await cancelAllTransfers()
}

/**
 * Deletes the bytes that belong to the library a reset drops: the local file
 * copies, the files staged for an import, and partial downloads.
 *
 * Cache eviction finds copies through the `fs` table, which the reset empties,
 * so it would never remove these afterwards, and no scan reads the staging or
 * download folders. After a resync or a sign-in to another account the old
 * library's copies would otherwise stay on the device, however large.
 *
 * Each folder is removed best effort, so a failure here cannot stop the reset
 * before it drops the database.
 */
async function removeLocalFiles(): Promise<void> {
  const folders = [
    ['files', removeFsStorageDirectory],
    ['import-staging', removeImportStagingDirectory],
    ['downloads', removeTempFsStorageDirectory],
  ] as const
  for (const [name, remove] of folders) {
    try {
      await remove()
    } catch (error) {
      logger.warn('app', 'remove_local_files_failed', { folder: name, error: error as Error })
    }
  }
  app().caches.fsFileUri.invalidateAll()
  await app().fs.ensureStorageDirectory()
  await ensureTempFsStorageDirectory()
}

// Preserved across both reset paths so log forwarding survives — useful for
// debugging the reset flows themselves. Cursor is intentionally NOT preserved:
// the DB is dropped, so a stale cursor would stall shipping.
const REMOTE_LOG_KEEP_KEYS = ['remoteLogEnabled', 'remoteLogEndpoint', 'deviceId']

// Resync additionally preserves onboarding/indexer so the user stays signed in.
const RESYNC_KEEP_KEYS = [...RESET_KEEP_KEYS, ...REMOTE_LOG_KEEP_KEYS]

async function clearAppState({ keepAuth }: { keepAuth: boolean }) {
  // Tear down the SDK first so the rust layer stops retrying uploads against
  // the DB we're about to drop.
  await resetSdk()

  // Cancel uploads and downloads (side-effect cleanup).
  await cancelAllTransfers()

  // Stop sinks before resetting the DB so neither writes to a replaced
  // connection; next initLogger() rebuilds against the new DB.
  shutdownDbLogAppender()
  shutdownRemoteLogShipper()

  // The local copies go before the database, as in the forced reset. A reset
  // cut off between the two then leaves rows whose copies read as missing,
  // where the other order would strand copies nothing references.
  await removeLocalFiles()

  // Drop and recreate all database tables.
  await resetDb()

  // Wipe AsyncStorage except the keep list. The Bearer token lives in
  // SecureStore and is preserved by both paths.
  const keepKeys = keepAuth ? RESYNC_KEEP_KEYS : REMOTE_LOG_KEEP_KEYS
  const allKeys = await AsyncStorage.getAllKeys()
  const toRemove = allKeys.filter((key) => !keepKeys.includes(key))
  if (toRemove.length > 0) {
    await AsyncStorage.multiRemove(toRemove)
  }
  if (!keepAuth) {
    // Sign-out also clears auth identity so the next launch returns to onboarding.
    await app().auth.clearAppKeys()
    await app().auth.clearMnemonicHash()
  }

  // Reset all in-memory state (zustand stores).
  resetAllStores()

  // Reset cursor caches.
  await resetPhotosArchiveCursor()
  await resetPruneThrottle()

  // Pin every SWR slot to `undefined` for the reset window so useShowSplash
  // holds via its `hasOnboarded === undefined` clause — without this, sign-out
  // briefly remounts RootTabs against the stale cached `true` before the
  // post-init refetch (in runResetFlow) lands the wiped value.
  await mutate(() => true, undefined, { revalidate: false })
}

export async function resetLocalDataAndResync() {
  await runResetFlow({ label: 'Clearing local data', keepAuth: true })
}

export async function resetLocalDataAndSignOut() {
  await runResetFlow({ label: 'Signing out', keepAuth: false })
}

async function runResetFlow({ label, keepAuth }: { label: string; keepAuth: boolean }) {
  // Show splash immediately so the UI stops rendering data we're about to wipe.
  startInitState()

  // Stop service intervals and wait for in-flight workers to finish before
  // tearing down the SDK and DB.
  await shutdownAllServiceIntervals()
  await stopFsEvictionScanner()
  await stopFsOrphanScanner()

  const success = await runSteps([
    {
      id: 'reset',
      label,
      message: 'Clearing data...',
      runner: () => clearAppState({ keepAuth }),
    },
  ])

  if (!success) {
    return
  }

  // Only on success, so a failed reset retries next launch. A user-triggered
  // reset records any pending nonce too: it cleared what that nonce was asking for.
  await recordForcedReset()

  // Re-initialize the app from clean state.
  await initApp()

  // Refetch every SWR slot now that the rebuilt app is healthy. Keys
  // preserved across resync (hasOnboarded, indexerURL) were pinned to
  // `undefined` by clearAppState and aren't touched by initApp, so without
  // this useShowSplash strands the splash on "Getting things ready..." until
  // the user suspends and reopens the app (which fires the same broadcast).
  await mutate(() => true)
}

function resetAllStores() {
  app().connection.setState({
    isConnected: false,
    connectionError: null,
    connectionProblem: null,
    isAuthing: false,
    isReconnecting: false,
  })
  app().sync.setState({
    isSyncingDown: false,
    syncDownCount: 0,
    syncDownProgress: 0,
    isSyncingUp: false,
    syncUpProcessed: 0,
    syncUpTotal: 0,
    syncGateStatus: 'idle',
  })
  app().uploads.clear()
  void app().downloads.cancelAll()
  resetFileSelection()
  resetSheets()
  closeShareLinkSheet()
  resetViewSettings()
  app().caches.libraryVersion.invalidate()
}

function startInitState(): void {
  app().init.setState({
    steps: {},
    isInitializing: true,
    initializationError: null,
  })
}

function endInitState(): void {
  app().init.setState({
    steps: {},
    isInitializing: false,
    initializationError: null,
  })
}

type StepDefinition = {
  id: string
  label: string
  message: string
  runner: (updateMessage: (message: string) => void) => Promise<void>
}

async function runSteps(steps: StepDefinition[]): Promise<boolean> {
  for (const stepDef of steps) {
    app().init.setStep({
      id: stepDef.id,
      label: stepDef.label,
      message: stepDef.message,
      startedAt: Date.now(),
    })

    const updateMessage = (message: string) => {
      const prev = app().init.getState().steps[stepDef.id]
      app().init.setStep({
        id: stepDef.id,
        label: stepDef.label,
        message,
        startedAt: prev?.startedAt ?? Date.now(),
      })
    }

    try {
      await stepDef.runner(updateMessage)
    } catch (error) {
      const message = getErrorMessage(error)
      updateMessage(message)
      app().init.setState({ initializationError: message })
      return false
    }
  }
  return true
}
