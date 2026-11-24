import { logger } from '@siastorage/logger'
import type { SdkAuthAdapters } from '../../adapters/auth'
import type { CryptoAdapter } from '../../adapters/crypto'
import type { DatabaseAdapter } from '../../adapters/db'
import type { MountAdapter } from '../../adapters/mount'
import type { ObjectsCursor, SdkAdapter } from '../../adapters/sdk'
import type { StorageAdapter } from '../../adapters/storage'
import type { ThumbnailAdapter } from '../../adapters/thumbnail'
import type { FsIOAdapter } from '../../services/fsFileUri'
import { LocalCopyLock } from '../../services/localCopyLock'
import { tidyCopies } from '../../services/localCopies'
import { type RestoreAsk, restoreFromMount } from '../../services/mountRestore'
import { MountHint, syncMount } from '../../services/mountSync'
import { type MemoryReader, TransferMemoryBudget } from '../../services/transferMemoryBudget'
import type { UploaderAdapters, UploadManager } from '../../services/uploader'
import { restampAllFiles } from '../../db/operations/providerChanges'
import { bytesToBase64 } from '../../lib/base64'
import {
  configuredCacheEviction,
  runCacheEviction,
  evictionRunner,
} from '../../services/cacheEviction'
import { swrCacheBy, swrFillableCacheBy } from '../../stores/swr'
import { coalesceChanges, createAppEvents } from '../events'
import { createLibraryVersionCache } from '../libraryVersionCache'
import { buildProviderNamespace } from './provider'
import type { AppCaches, AppService, AppServiceInternal } from '../service'
import type { ConnectionState, InitState, SyncState } from '../stores'
import { buildAuthNamespace } from './auth'
import { buildDbNamespaces } from './db'
import { buildDownloadsNamespace, type DownloadObjectAdapter } from './downloads'
import { buildSettingsNamespace } from './settings'
import { buildSharesNamespace } from './shares'
import { buildThumbnailBytes, MAX_INLINE_THUMBNAIL_BYTES } from './thumbnailBytes'
import { buildUploaderNamespace, initUploader } from './uploader'
import { buildUploadsNamespace } from './uploads'

export type { UploaderAdapters }

/** All adapters required to create an AppService instance. */
export interface AppServiceAdapters {
  db: DatabaseAdapter
  storage: StorageAdapter
  secrets: StorageAdapter
  crypto: CryptoAdapter
  fsIO: FsIOAdapter
  downloadObject: DownloadObjectAdapter
  uploader: UploaderAdapters
  sdkAuth: SdkAuthAdapters
  thumbnail?: ThumbnailAdapter
  detectMimeType?: (path: string, name?: string) => Promise<string | null>
  /**
   * Absolute directory an OS shell and this process both reach, for path
   * handoff. Absent means no shell is attached and every handoff call fails
   * closed.
   */
  handoffDir?: string
  /** Lowered by tests, which cannot afford to write a full page of rows. */
  maxPageSize?: number
  /** Lowered by tests, which cannot afford to wait out a missing thumbnail. */
  thumbnailWaitMs?: number
  /** Zero in tests, so every `retryThumbnails` pass retries every thumbnail. */
  thumbnailRetryBackoffMs?: number
  /** Reads how much memory the device can spare. Left out, transfers get a fixed budget. */
  readMemory?: MemoryReader
  /** How often a read moves a file's usedAt, at most. Left out, `USED_AT_UPDATE_INTERVAL`. */
  usedAtUpdateIntervalMs?: number
  /** The cache's minimum age until `cacheMinAge` is set. Left out, `FS_EVICTABLE_MIN_AGE`. */
  cacheMinAgeMs?: number
  /** Reaches the operating system about the mount. Only a host with a mount passes one. */
  mount?: MountAdapter
}

/** The result of creating an AppService: the public service, internal APIs, and upload manager. */
export interface AppServiceResult {
  service: AppService
  internal: AppServiceInternal
  uploadManager: UploadManager
}

/**
 * Creates the AppService facade with all namespaces wired together.
 * Called once per platform (mobile, desktop main, CLI, web).
 */
const DEFERRED_CACHE_METHODS = new Set(['invalidate', 'invalidateAll', 'set'])

/**
 * The caches as a transaction body sees them: invalidations queue in
 * `invalidations` and run once the transaction commits, and are dropped if it
 * rolls back. Run inside the body, an invalidation would refetch a mounted
 * query before the commit and cache what it read: the rows from before the
 * commit on mobile, whose reads run on separate connections, or rows a
 * rollback then discards where reads share the transaction's connection.
 */
function afterCommit(caches: AppCaches, invalidations: Array<() => void>): AppCaches {
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value = Reflect.get(obj, prop, receiver)
        if (typeof value === 'function') {
          if (!DEFERRED_CACHE_METHODS.has(String(prop))) return value
          return (...args: unknown[]) => {
            invalidations.push(() => value.apply(obj, args))
          }
        }
        return value && typeof value === 'object' ? wrap(value) : value
      },
    })
  return wrap(caches)
}

export function createAppService(adapters: AppServiceAdapters): AppServiceResult {
  const caches: AppCaches = {
    tags: swrFillableCacheBy(),
    directories: swrCacheBy(),
    library: swrCacheBy(),
    imports: swrCacheBy(),
    fileById: swrCacheBy(),
    thumbnails: {
      best: swrCacheBy(),
      byFileId: swrCacheBy(),
    },
    fsFileUri: swrFillableCacheBy<string | null>(),
    libraryVersion: createLibraryVersionCache(),
    settings: swrCacheBy(),
    sync: swrCacheBy(),
    uploads: swrCacheBy(),
    downloads: swrCacheBy(),
    connection: swrCacheBy(),
    init: swrCacheBy(),
    sdk: swrCacheBy(),
    hosts: swrCacheBy(),
    shareLinks: swrCacheBy(),
  }

  const raw = createAppEvents()
  // The scopes with no counter of their own react here, as subscribers like
  // anything else, so an emit site can never forget the cache bust.
  raw.on((scope) => {
    if (scope === 'sync') caches.sync.invalidate()
    else if (scope === 'connection') caches.connection.invalidate()
  })
  // Every library mutation already bumps this counter, so one subscription
  // here catches all of them and no mutation has to emit for itself.
  caches.libraryVersion.subscribe(() => raw.emit('library'))
  // Only this coalesced view leaves the file, so the raw firehose can never
  // reach a socket by accident.
  const events = coalesceChanges(raw)

  let sdkRef: SdkAdapter | null = null

  let syncState: SyncState = {
    isLeader: false,
    isSyncingDown: false,
    syncDownCount: 0,
    syncDownProgress: 0,
    syncDownRuns: 0,
    isSyncingUp: false,
    syncUpProcessed: 0,
    syncUpTotal: 0,
    syncGateStatus: 'idle',
  }

  let connectionState: ConnectionState = {
    isConnected: false,
    connectionError: null,
    connectionProblem: null,
    isAuthing: false,
    isReconnecting: false,
  }

  // Default to true so the splash screen holds until startInitState
  // explicitly flips it. Otherwise the very first render — which fires
  // before initApp's useEffect runs — sees isInitializing=false and the
  // splash gate falls through, mounting RootTabs against an unloaded DB.
  let initState: InitState = {
    steps: {},
    isInitializing: true,
    initializationError: null,
  }

  const uploadsNamespace = buildUploadsNamespace(caches)

  const { namespace: uploaderNamespace, manager: uploadManager } = buildUploaderNamespace(
    adapters.db,
    adapters.fsIO,
  )

  const transferBudget = new TransferMemoryBudget(adapters.readMemory ?? (() => null))
  const localCopyLock = new LocalCopyLock()
  const mountHint = new MountHint()
  const downloadsNamespace = buildDownloadsNamespace(
    adapters.db,
    adapters.fsIO,
    adapters.downloadObject,
    adapters.storage,
    caches,
    () => sdkRef,
    transferBudget,
    localCopyLock,
  )

  const thumbnailBytes = buildThumbnailBytes({
    fsIO: adapters.fsIO,
    localCopyLock,
    downloadFile: (fileId, priority) => downloadsNamespace.downloadFile(fileId, priority),
    caches,
  })

  const settingsNamespace = buildSettingsNamespace(
    adapters.storage,
    caches,
    async () => {
      await restampAllFiles(adapters.db)
      caches.libraryVersion.invalidate()
    },
    adapters.cacheMinAgeMs,
    () => service.mountCopies.deleteAll(),
  )
  const authNamespace = buildAuthNamespace(adapters.secrets, adapters.crypto, adapters.sdkAuth)

  const sharesNamespace = buildSharesNamespace(
    adapters.db,
    () => sdkRef,
    () => settingsNamespace.getIndexerURL(),
    (indexerURL) => authNamespace.getAppKey(indexerURL),
    () => caches.shareLinks.invalidateAll(),
    (indexerURL) => service.files.trashOlderVersions(indexerURL),
    (ids) => uploadManager.releaseHeldSaves(ids),
  )

  const databaseNamespaces = (db: DatabaseAdapter, namespaceCaches: AppCaches = caches) =>
    buildDbNamespaces(db, namespaceCaches, uploadsNamespace, adapters.fsIO, {
      crypto: adapters.crypto,
      thumbnail: adapters.thumbnail,
      detectMimeType: adapters.detectMimeType,
      localCopyLock,
      usedAtUpdateIntervalMs: adapters.usedAtUpdateIntervalMs,
    })
  const withTransaction: AppServiceInternal['withTransaction'] = async (fn) => {
    const invalidations: Array<() => void> = []
    await adapters.db.withTransactionAsync((tx) =>
      fn(databaseNamespaces(tx, afterCommit(caches, invalidations))),
    )
    for (const invalidate of invalidations) invalidate()
  }

  const rootNamespaces = databaseNamespaces(adapters.db)

  const service: AppService = {
    // PRAGMA optimize refreshes query planner stats for tables flagged as
    // having stale sqlite_stat*. WAL trimming is delegated to SQLite's own
    // wal_autocheckpoint (set at DB open) which fires inside the writer's
    // commit path — a manual wal_checkpoint(PASSIVE) statement here would
    // instead run as a queued prepared statement whose finalizeAsync can
    // surface SQLITE_LOCKED under concurrent reader load.
    optimize: async () => {
      await adapters.db.execAsync('PRAGMA optimize')
    },
    ...rootNamespaces,
    thumbnails: {
      ...rootNamespaces.thumbnails,
      read: async (fileId, size) => {
        // Eviction removes a trashed file's thumbnails, and reading one would
        // download it again.
        const file = await rootNamespaces.files.getById(fileId)
        if (!file || file.trashedAt !== null || file.deletedAt !== null) return null
        const thumb = await rootNamespaces.thumbnails.getByFileIdAndSize(fileId, size)
        if (!thumb || thumb.size > MAX_INLINE_THUMBNAIL_BYTES) return null
        const bytes = await thumbnailBytes.read(thumb)
        return bytes ? { mimeType: thumb.type, data: bytesToBase64(bytes) } : null
      },
    },
    settings: settingsNamespace,
    storage: {
      getItem: (k) => adapters.storage.getItem(k),
      setItem: (k, v) => adapters.storage.setItem(k, v),
      removeItem: (k) => adapters.storage.deleteItem(k),
    },
    secrets: {
      getItem: (k) => adapters.secrets.getItem(k),
      setItem: (k, v) => adapters.secrets.setItem(k, v),
      deleteItem: (k) => adapters.secrets.deleteItem(k),
    },
    auth: authNamespace,
    sync: {
      getState: () => ({ ...syncState }),
      setState: (patch) => {
        syncState = { ...syncState, ...patch }
        raw.emit('sync')
      },
      getSyncDownCursor: async () => {
        const raw = await adapters.storage.getItem('syncDownCursor')
        if (!raw) return undefined
        const parsed = JSON.parse(raw)
        return { id: parsed.id, after: new Date(parsed.after) } as ObjectsCursor
      },
      setSyncDownCursor: async (cursor: ObjectsCursor | undefined) => {
        if (!cursor) {
          await adapters.storage.setItem('syncDownCursor', '')
        } else {
          await adapters.storage.setItem(
            'syncDownCursor',
            JSON.stringify({
              id: cursor.id,
              after: cursor.after.getTime(),
            }),
          )
        }
      },
    },
    uploads: uploadsNamespace,
    provider: buildProviderNamespace({
      getService: () => service,
      db: adapters.db,
      withTransaction,
      fsIO: adapters.fsIO,
      handoffDir: adapters.handoffDir,
      maxPageSize: adapters.maxPageSize,
      thumbnailWaitMs: adapters.thumbnailWaitMs,
      thumbnailRetryBackoffMs: adapters.thumbnailRetryBackoffMs,
      getSdk: () => sdkRef,
      downloadObject: adapters.downloadObject,
      transferBudget,
      localCopyLock,
      mountHint,
      thumbnailBytes,
    }),
    mount: {
      dehydrate: async (stackIds, signal) => {
        const mount = await settingsNamespace.getMount()
        if (!mount || !adapters.mount) return null
        return adapters.mount.dehydrate(mount, stackIds, signal)
      },
      resend: async (stackIds, signal) => {
        const mount = await settingsNamespace.getMount()
        if (!mount || !adapters.mount) return null
        return adapters.mount.resend(mount, stackIds, signal)
      },
      changes: async (cursor, signal) => {
        const mount = await settingsNamespace.getMount()
        if (!mount || !adapters.mount) return null
        return adapters.mount.changes(mount, cursor, signal)
      },
    },
    downloads: downloadsNamespace,
    cache: {
      evict: () => eviction.evict(),
      clear: () => eviction.clear(),
      startClear: async () => {
        // A failure shows through `clearState` as `lastBytesFreed` null.
        void eviction
          .clear()
          .catch((e) => logger.error('cacheEviction', 'clear_failed', { error: e as Error }))
        return eviction.clearState()
      },
      clearState: async () => eviction.clearState(),
      bytesOnDevice: async () =>
        (await service.fs.calcTotalSize()) + (await service.mountCopies.onlyBytes()),
    },
    shares: sharesNamespace,
    connection: {
      getState: () => ({ ...connectionState }),
      setState: (patch) => {
        connectionState = { ...connectionState, ...patch }
        raw.emit('connection')
      },
    },
    init: {
      getState: () => ({ ...initState }),
      setState: (patch) => {
        initState = { ...initState, ...patch }
        caches.init.set({ ...initState })
      },
      setStep: (step) => {
        initState = {
          ...initState,
          steps: { ...initState.steps, [step.id]: step },
        }
        caches.init.set({ ...initState })
      },
      removeStep: (id) => {
        const { [id]: _, ...rest } = initState.steps
        initState = { ...initState, steps: rest }
        caches.init.set({ ...initState })
      },
    },
    uploader: uploaderNamespace,
    hosts: async () => {
      if (!sdkRef) throw new Error('SDK not initialized')
      return sdkRef.hosts()
    },
    account: async () => {
      if (!sdkRef) throw new Error('SDK not initialized')
      return sdkRef.account()
    },
    caches,
  }

  // When each file the system was asked to hand back was asked for, and when
  // it may be asked for again.
  const restoreAsks = new Map<string, RestoreAsk>()
  const eviction = evictionRunner(
    (config, signal) => runCacheEviction(service, config, signal),
    () => configuredCacheEviction(service),
    async (signal) => {
      await syncMount(service, signal)
      await tidyCopies(service, { signal })
    },
  )

  const internal: AppServiceInternal = {
    transferBudget,
    setSdk: (sdk) => {
      sdkRef = sdk
      caches.sdk.invalidate()
    },
    getSdk: () => sdkRef,
    requireSdk: () => {
      if (!sdkRef) throw new Error('SDK not initialized')
      return sdkRef
    },
    initUploader: () => initUploader(uploadManager, service, internal, adapters.uploader),
    withTransaction,
    events,
    evictCache: (signal) => eviction.evict(signal),
    syncMountIfHinted: async (signal) => {
      // A running pass may be past its read of the mount's files, so the hint
      // waits for the next check rather than being spent on it.
      if (!adapters.mount || eviction.busy() || !mountHint.take(Date.now())) return
      await eviction.walk(signal)
    },
    restoreFromMount: (signal) => restoreFromMount(service, restoreAsks, signal),
    stopEviction: () => eviction.stop(),
  }

  return { service, internal, uploadManager }
}
