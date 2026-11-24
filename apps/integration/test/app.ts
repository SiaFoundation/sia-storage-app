import type { MountAdapter } from '@siastorage/core/adapters'
import type {
  DatabaseAdapter,
  SQLParam,
  SQLRunResult,
  ThumbnailAdapter,
} from '@siastorage/core/adapters'
// oxlint-disable-next-line no-restricted-imports -- test harness needs internal API access
import type { AppService, AppServiceInternal } from '@siastorage/core/app'
import { createAppService } from '@siastorage/core/app'
import { runMigrations } from '@siastorage/core/db'
import { coreMigrations, sortMigrations } from '@siastorage/core/db/migrations'
import type {
  Directory,
  DirectoryWithCount,
  Tag,
  TagWithCount,
} from '@siastorage/core/db/operations'
import type { LocalObjectRef } from '@siastorage/core/encoding/localObject'
import { createSuspensionManager } from '@siastorage/core/services/suspension'
import { detectMimeType } from '@siastorage/core/lib/detectMimeType'
import { ServiceScheduler } from '@siastorage/core/lib/serviceInterval'
import type { FsIOAdapter } from '@siastorage/core/services/fsFileUri'
import { syncDownEventsBatch } from '@siastorage/core/services/syncDownEvents'
import { syncUpMetadataBatch } from '@siastorage/core/services/syncUpMetadata'
import { ThumbnailScanner } from '@siastorage/core/services/thumbnailScanner'
import type { MemoryReader } from '@siastorage/core/services/transferMemoryBudget'
import type { UploadManager } from '@siastorage/core/services/uploader'
import type { FileRecord, FileUpdate, UpdatedAtWrite } from '@siastorage/core/types'
import { createBetterSqlite3Database } from '@siastorage/node-adapters/database'
import { createInMemoryStorage } from '@siastorage/node-adapters/storage'
import { createEmptyIndexerStorage, type MockIndexerStorage, MockSdk } from '@siastorage/sdk-mock'
import * as nodeFs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  buildTestSdkAdapter,
  createFsAdapter,
  createMockFsIO,
  createMockThumbnailAdapter,
  createSharpThumbnailAdapter,
  createTestUploaderAdapters,
} from './adapters'
import {
  type TestFileFactory,
  type TestFileInput,
  type UploadState,
  waitForCondition,
} from './utils'

export {
  generateTestFiles,
  sleep,
  type TestFileFactory,
  type TestFileInput,
  type UploadState,
  waitForCondition,
} from './utils'
import { type ContentHash } from '@siastorage/core/lib/contentHash'

/**
 * File-backed better-sqlite3 database with the same PRAGMAs as the mobile
 * app (WAL, busy_timeout, foreign_keys). Stays open across suspension —
 * the suspend pipeline no longer closes the DB.
 */
function createTestDatabase(dbPath: string) {
  let inner: DatabaseAdapter | null = null

  function requireOpen(): DatabaseAdapter {
    if (!inner) throw new Error('Database is closed')
    return inner
  }

  const proxy: DatabaseAdapter = {
    getAllAsync<T>(sql: string, ...params: SQLParam[]): Promise<T[]> {
      return requireOpen().getAllAsync(sql, ...params)
    },
    getFirstAsync<T>(sql: string, ...params: SQLParam[]): Promise<T | null> {
      return requireOpen().getFirstAsync(sql, ...params)
    },
    runAsync(sql: string, ...params: SQLParam[]): Promise<SQLRunResult> {
      return requireOpen().runAsync(sql, ...params)
    },
    execAsync(sql: string): Promise<void> {
      return requireOpen().execAsync(sql)
    },
    withTransactionAsync(fn: (tx: DatabaseAdapter) => Promise<void>): Promise<void> {
      return requireOpen().withTransactionAsync(fn)
    },
  }

  return {
    proxy,
    async open() {
      const db = createBetterSqlite3Database(dbPath)
      await db.execAsync(
        'PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON',
      )
      await runMigrations(db, sortMigrations(coreMigrations))
      inner = db
    },
    close() {
      inner?.close?.()
      inner = null
    },
    get isOpen() {
      return inner !== null
    },
  }
}

const INDEXER_URL = 'https://test.indexer'
const SYNC_INTERVAL = 200
const THUMBNAIL_SCAN_INTERVAL = 1000
const DB_OPTIMIZE_INTERVAL = 5000

export interface TestAppOptions {
  /** Directory the provider namespace accepts handoff paths under. */
  handoffDir?: string
  /** Lowered so a paging test does not have to write 500 rows. */
  maxPageSize?: number
  /** Lowered so a test of a thumbnail that never arrives does not wait out the default. */
  thumbnailWaitMs?: number
  /** Zero so a test can run retry passes back to back. */
  thumbnailRetryBackoffMs?: number
  fsIO?: Partial<FsIOAdapter>
  thumbnail?: Partial<ThumbnailAdapter>
  crypto?: { sha256: (data: ArrayBuffer) => Promise<string> }
  detectMimeType?: (path: string, name?: string) => Promise<string | null>
  readMemory?: MemoryReader
  /** Stands in for the operating system's side of a mount, such as the macOS Finder agent. */
  mount?: MountAdapter
  /**
   * The link pass as a phone runs it: on its own interval, slower than sync,
   * and listing the indexer only every few minutes. By default every test
   * device lists it on each sync tick.
   */
  shareLinkPass?: { interval: number; refresh: boolean }
}

export interface TestApp {
  /** The read-ahead each download asked the SDK for, in the order they ran. */
  downloadChunks: number[]
  /**
   * `uploader: false` leaves the uploader unstarted, as the desktop daemon's
   * is until a sign-in succeeds. `internal.initUploader()` starts it.
   */
  start(opts?: { uploader?: boolean }): Promise<void>
  shutdown(): Promise<void>
  pause(): void
  resume(): void
  suspend(): Promise<void>
  resumeFromSuspension(): Promise<void>
  isSuspended(): boolean
  /** Records foreground/background state on the suspension manager. When
   * transitioning to background with no BG tasks running, the manager
   * auto-suspends. When transitioning to foreground, it auto-resumes. */
  setAppState(state: 'foreground' | 'background'): Promise<void>
  /** Register a simulated BG task. Returns once DB is open. */
  registerBackgroundTask(id: string): Promise<void>
  /** Release a simulated BG task. If it was the last AND appState is
   * background, awaits a suspend. */
  releaseBackgroundTask(id: string): Promise<void>
  getRunningBackgroundTaskIds(): readonly string[]
  /** Convenience: register → run fn → release (always releases even if
   * fn throws). Mirrors what backgroundTasks.ts does in production. */
  simulateBackgroundTask(id: string, fn: () => Promise<void>): Promise<void>
  /** Cumulative call counts for the suspension manager hooks. Tests use
   * this to assert that platform-level glue (e.g. SWR re-enable) fires
   * correctly across the four BG-task lifecycle scenarios. Read-only —
   * the harness owns the counters; tests should only inspect them. */
  readonly hookCalls: Readonly<{
    onAfterSuspend: number
    onAfterResume: number
    onForegroundActive: number
  }>

  app: AppService
  internal: AppServiceInternal
  /** Makes every insert into `table` fail with `message` until the returned cleanup runs. */
  failInserts(table: string, message: string): Promise<() => Promise<void>>
  sdk: MockSdk
  uploadManager: UploadManager
  thumbnailScanner: ThumbnailScanner
  tempDir: string

  getFiles(): Promise<FileRecord[]>
  getFileById(id: string): Promise<FileRecord | null>

  triggerSyncDown(): void
  triggerSyncUp(): void
  triggerThumbnailScan(): void

  waitForFileCount(count: number, timeout?: number): Promise<void>
  waitForCondition(fn: () => boolean | Promise<boolean>, timeout?: number): Promise<void>
  waitForNoActiveUploads(timeout?: number): Promise<void>
  waitForUploadStatus(fileId: string, status: string | 'removed', timeout?: number): Promise<void>
  waitForUploadCount(count: number, timeout?: number): Promise<void>
  waitForThumbnails(fileIds: string[], timeout?: number): Promise<void>

  getUploadState(fileId: string): UploadState | undefined
  getUploadCounts(): { total: number }
  getActiveUploads(): Array<{ id: string; status: string }>
  getActiveUploadCount(): number

  readThumbnailsByFileId(fileId: string): Promise<FileRecord[]>

  createFileRecord(record: {
    id: string
    name: string
    type: string
    kind: string
    size: number
    hash: ContentHash
    createdAt: number
    updatedAt: number
    mediaAssetId?: string | null
    addedAt?: number
    trashedAt?: number | null
    deletedAt?: number | null
    thumbForId?: string
    thumbSize?: number
  }): Promise<void>

  addFiles(fileFactories: TestFileFactory[]): Promise<TestFileInput[]>

  addTagToFile(fileId: string, tagName: string): Promise<void>
  readTagsForFile(fileId: string): Promise<Tag[]>
  readAllTagsWithCounts(): Promise<TagWithCount[]>
  renameTag(tagId: string, newName: string): Promise<void>

  createDirectory(name: string): Promise<Directory>
  moveFileToDirectory(fileId: string, dirId: string): Promise<void>
  renameDirectory(dirId: string, newName: string): Promise<void>
  readDirectoryPathForFile(fileId: string): Promise<string | undefined>
  readAllDirectoriesWithCounts(): Promise<DirectoryWithCount[]>

  updateFileRecord(update: FileUpdate, opts: { updatedAt: UpdatedAtWrite }): Promise<void>
  readLocalObjectsForFile(fileId: string): Promise<LocalObjectRef[]>

  removeFsFile(fileId: string, type: string): Promise<void>
  listFsFiles(): Promise<string[]>
  getFsFileUri(
    file: { id: string; type: string },
    opts?: { recordUse?: boolean },
  ): Promise<string | null>

  setConnected(connected: boolean): void
  areServicesRunning(): boolean
}

export function createTestApp(
  indexerStorage?: MockIndexerStorage,
  options?: TestAppOptions,
): TestApp {
  // Always a real dir, even with a mock fsIO: generateTestFiles writes fixture
  // bytes here via addFiles(), and a mock-adapter run still needs somewhere
  // real (and cleaned up in teardown) to put them rather than the cwd.
  const tempDir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'core-test-'))
  const dbDir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'core-test-db-'))
  const dbPath = path.join(dbDir, 'test.db')

  const testDb = createTestDatabase(dbPath)
  const db = testDb.proxy

  const storage = createInMemoryStorage()
  const scheduler = new ServiceScheduler()
  const sdk = new MockSdk(indexerStorage ?? createEmptyIndexerStorage())
  const appKey = sdk.appKey()
  const thumbnailScanner = new ThumbnailScanner()
  let connected = true

  const secrets = createInMemoryStorage()
  const crypto = options?.crypto ?? {
    sha256: async (data: ArrayBuffer) => {
      const { createHash } = await import('crypto')
      const hash = createHash('sha256').update(Buffer.from(data)).digest('hex')
      return hash
    },
  }

  const fsIO = options?.fsIO ? createMockFsIO(options.fsIO) : createFsAdapter({ tempDir }).fsIO
  const testSdkAdapter = buildTestSdkAdapter(sdk, appKey)

  const thumbnailAdapter = options?.thumbnail
    ? createMockThumbnailAdapter(options.thumbnail)
    : createSharpThumbnailAdapter()

  const detectMimeTypeFn =
    options?.detectMimeType ??
    (async (filePath: string, name?: string) => {
      const resolved = filePath.replace('file://', '')
      const result = detectMimeType({ fileName: name ?? resolved })
      return result === 'application/octet-stream' ? null : result
    })

  const downloadChunks: number[] = []
  const {
    service: appService,
    internal,
    uploadManager,
  } = createAppService({
    db,
    handoffDir: options?.handoffDir,
    maxPageSize: options?.maxPageSize,
    thumbnailWaitMs: options?.thumbnailWaitMs,
    thumbnailRetryBackoffMs: options?.thumbnailRetryBackoffMs,
    readMemory: options?.readMemory,
    mount: options?.mount,
    storage,
    secrets,
    crypto,
    fsIO,
    downloadObject: {
      async download({ file, object, sdk, onProgress, maxBufferedChunks }) {
        downloadChunks.push(maxBufferedChunks)
        const data = await sdk.downloadByObjectId(object.id)
        onProgress(1)
        if (!fsIO.writeFile) throw new Error('writeFile not implemented')
        await fsIO.writeFile(file, data)
      },
      // Writes at the offset, as the real adapter does. A slice put at the
      // front would read back as a file ending where the range does.
      async downloadRangeToPath({ object, sdk, destPath, offset, length }) {
        const data = await sdk.downloadByObjectId(object.id)
        const slice = Buffer.from(data).subarray(offset, offset + length)
        const file = Buffer.alloc(offset + slice.byteLength)
        slice.copy(file, offset)
        nodeFs.writeFileSync(destPath, file)
        return slice.byteLength
      },
      async downloadFromShareUrl() {
        throw new Error('downloadFromShareUrl not implemented in integration tests')
      },
    },
    uploader: createTestUploaderAdapters(),
    sdkAuth: {
      createBuilder: async (_indexerUrl: string, _appMeta: string) => {},
      requestConnection: async () => '',
      waitForApproval: async () => {},
      connectWithKey: async () => false,
      register: async () => '',
      generateRecoveryPhrase: () => '',
      validateRecoveryPhrase: () => {},
      cancelAuth: () => {},
    },
    thumbnail: thumbnailAdapter,
    detectMimeType: detectMimeTypeFn,
  })
  function runSyncDown(signal: AbortSignal) {
    if (!connected) return
    return syncDownEventsBatch(signal, appService, internal)
  }

  function runSyncUp(signal: AbortSignal) {
    if (!connected) return
    return syncUpMetadataBatch(100, 5, signal, appService, internal)
  }

  async function runThumbScan(signal: AbortSignal) {
    await thumbnailScanner.runScan(signal)
  }

  const syncDown = scheduler.createInterval({
    name: 'syncDownEvents',
    worker: runSyncDown,
    interval: SYNC_INTERVAL,
  })

  const syncUp = scheduler.createInterval({
    name: 'syncUpMetadata',
    worker: runSyncUp,
    interval: SYNC_INTERVAL,
  })

  // Lists the account's keys on every pass rather than every few minutes, so a
  // link changed on one test device reaches the other within a tick.
  const shareLinkPass = options?.shareLinkPass ?? { interval: SYNC_INTERVAL, refresh: true }
  const shareLinks = scheduler.createInterval({
    name: 'shareLinks',
    worker: async () => {
      if (!connected) return
      await appService.shares.syncLinks({ refresh: shareLinkPass.refresh })
    },
    interval: shareLinkPass.interval,
  })

  const thumbScan = scheduler.createInterval({
    name: 'thumbnailScanner',
    worker: runThumbScan,
    interval: THUMBNAIL_SCAN_INTERVAL,
  })

  const dbOptimize = scheduler.createInterval({
    name: 'dbOptimize',
    worker: async () => {
      await appService.optimize()
    },
    interval: DB_OPTIMIZE_INTERVAL,
  })

  const hookCalls = {
    onAfterSuspend: 0,
    onAfterResume: 0,
    onForegroundActive: 0,
  }

  // Tests use a single better-sqlite3 connection that stays open across
  // suspension; the iOS gate/interrupt machinery has nothing to gate or
  // cancel here, so the adapter methods are no-ops.
  const suspensionManager = createSuspensionManager({
    scheduler: {
      pause: () => scheduler.pause(),
      abort: () => scheduler.abortAll(),
      resume: () => scheduler.resume(),
    },
    uploader: {
      suspend: () => uploadManager.suspend(),
      resume: () => uploadManager.resume(),
      adjustBatchForSuspension: () => uploadManager.adjustBatchForSuspension(),
    },
    db: {
      gate: () => {},
      ungate: () => {},
      waitForIdle: () => Promise.resolve(),
      interrupt: () => {},
      getInflightCount: () => 0,
    },
    // Test env has no iOS background-time concept; report "unbounded".
    platform: {
      getBackgroundTimeRemainingMs: () => Number.POSITIVE_INFINITY,
    },
    hooks: {
      onAfterSuspend: () => {
        hookCalls.onAfterSuspend += 1
      },
      onAfterResume: () => {
        hookCalls.onAfterResume += 1
      },
      onForegroundActive: () => {
        hookCalls.onForegroundActive += 1
      },
    },
  })

  return {
    downloadChunks,
    app: appService,
    internal,
    async failInserts(table, message) {
      const trigger = `test_fail_${table}`
      await db.execAsync(
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, '${message}'); END`,
      )
      return () => db.execAsync(`DROP TRIGGER ${trigger}`)
    },
    sdk,
    uploadManager,
    thumbnailScanner,
    tempDir,

    async start(opts) {
      await testDb.open()
      await appService.optimize()
      internal.setSdk(testSdkAdapter)
      appService.connection.setState({ isConnected: true })
      await appService.settings.setIndexerURL(INDEXER_URL)
      if (opts?.uploader !== false) internal.initUploader()
      dbOptimize.init()
      syncDown.init()
      syncUp.init()
      shareLinks.init()
      thumbnailScanner.initialize(appService)
      thumbScan.init()
    },

    async shutdown() {
      await appService.uploader.shutdown()
      thumbnailScanner.reset()
      await scheduler.shutdown()
      await new Promise((r) => setTimeout(r, 100))
      testDb.close()
      for (const dir of [tempDir, dbDir]) {
        if (dir) {
          try {
            nodeFs.rmSync(dir, { recursive: true })
          } catch {
            // ignore cleanup errors
          }
        }
      }
    },

    pause() {
      scheduler.pause()
    },

    resume() {
      scheduler.resume()
    },

    suspend: () => suspensionManager.suspend(),

    resumeFromSuspension: () => suspensionManager.resume(),

    isSuspended: () => suspensionManager.isSuspended(),

    setAppState: (state) => suspensionManager.setAppState(state),

    registerBackgroundTask: (id) => suspensionManager.registerBackgroundTask(id),
    releaseBackgroundTask: (id) => suspensionManager.releaseBackgroundTask(id),
    getRunningBackgroundTaskIds: () => suspensionManager.getRunningBackgroundTaskIds(),

    async simulateBackgroundTask(id, fn) {
      await suspensionManager.registerBackgroundTask(id)
      try {
        await fn()
      } finally {
        await suspensionManager.releaseBackgroundTask(id)
      }
    },

    hookCalls,

    triggerSyncDown() {
      syncDown.triggerNow()
    },

    triggerSyncUp() {
      syncUp.triggerNow()
    },

    triggerThumbnailScan() {
      thumbScan.triggerNow()
    },

    async getFiles() {
      return appService.files.query({
        order: 'ASC',
        includeThumbnails: true,
        includeOldVersions: true,
        includeTrashed: true,
        includeDeleted: true,
      })
    },

    async getFileById(id) {
      return appService.files.getById(id)
    },

    async waitForFileCount(count, timeout = 15_000) {
      const queryOpts = {
        order: 'ASC',
        includeThumbnails: true,
        includeOldVersions: true,
        includeTrashed: true,
        includeDeleted: true,
      } as const
      const start = Date.now()
      while (Date.now() - start < timeout) {
        const files = await appService.files.query(queryOpts)
        if (files.length === count) return
        await new Promise((r) => setTimeout(r, 50))
      }
      const final = await appService.files.query(queryOpts)
      throw new Error(`Expected ${count} files but got ${final.length} within ${timeout}ms`)
    },

    async waitForCondition(fn, timeout = 15_000) {
      const start = Date.now()
      while (Date.now() - start < timeout) {
        if (await fn()) return
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`Condition not met within ${timeout}ms`)
    },

    async waitForNoActiveUploads(timeout = 30_000) {
      await waitForCondition(
        async () => {
          const { uploads } = appService.uploads.getState()
          const active = Object.values(uploads).filter(
            (u) => u.status !== 'error' && u.status !== 'done',
          )
          if (active.length > 0) return false
          // The uploader sends older versions too, so one replaced before it
          // uploaded is still pending.
          const pending = await appService.files.query({
            limit: 1,
            order: 'ASC',
            pinned: { indexerURL: INDEXER_URL, isPinned: false },
            fileExistsLocally: true,
            includeThumbnails: true,
            includeOldVersions: true,
            includeTrashed: true,
            includeDeleted: true,
          })
          return pending.length === 0
        },
        { timeout, message: 'No active uploads and no pending files' },
      )
    },

    async waitForUploadStatus(fileId, status, timeout = 30_000) {
      await waitForCondition(
        () => {
          const entry = appService.uploads.getEntry(fileId)
          if (status === 'removed') return entry === undefined
          return entry?.status === status
        },
        { timeout, message: `Upload ${fileId} to reach ${status}` },
      )
    },

    async waitForUploadCount(count, timeout = 30_000) {
      await waitForCondition(
        () => {
          const { uploads } = appService.uploads.getState()
          return Object.keys(uploads).length === count
        },
        {
          timeout,
          message: `Upload count to be ${count}`,
        },
      )
    },

    async waitForThumbnails(fileIds, timeout = 30_000) {
      await waitForCondition(
        async () => {
          for (const fileId of fileIds) {
            const thumbs = await appService.thumbnails.getForFile(fileId)
            if (thumbs.length === 0) return false
          }
          return true
        },
        { timeout, message: 'Thumbnails to be generated' },
      )
    },

    getUploadState: (fileId) => {
      const entry = appService.uploads.getEntry(fileId)
      if (!entry) return undefined
      return {
        id: entry.id,
        status: entry.status,
        progress: entry.progress,
        size: entry.size,
        error: entry.error,
        batchId: entry.batchId,
        batchCount: entry.batchFileCount,
      }
    },
    getUploadCounts: () => {
      const { uploads } = appService.uploads.getState()
      return { total: Object.keys(uploads).length }
    },
    getActiveUploads: () => {
      const { uploads } = appService.uploads.getState()
      return Object.values(uploads)
        .filter((u) => u.status !== 'error' && u.status !== 'done')
        .map((u) => ({ id: u.id, status: u.status }))
    },
    getActiveUploadCount: () => {
      const { uploads } = appService.uploads.getState()
      return Object.values(uploads).filter((u) => u.status !== 'error' && u.status !== 'done')
        .length
    },

    readThumbnailsByFileId: (fileId) => appService.thumbnails.getForFile(fileId),

    async createFileRecord(record) {
      const now = Date.now()
      await appService.files.create({
        addedAt: now,
        trashedAt: null,
        deletedAt: null,
        mediaAssetId: null,
        ...record,
      } as Parameters<AppService['files']['create']>[0])
      if (record.kind === 'file') {
        await appService.fs.upsertMeta({
          fileId: record.id,
          size: record.size,
          addedAt: now,
          usedAt: now,
        })
      }
    },

    async addFiles(fileFactories) {
      const now = Date.now()
      const files: TestFileInput[] = []
      for (const factory of fileFactories) {
        const file = factory(tempDir)
        files.push(file)
        await appService.files.create({
          id: file.id,
          name: file.name,
          type: file.type,
          kind: 'file',
          size: file.size,
          hash: file.hash,
          createdAt: now,
          updatedAt: now,
          mediaAssetId: null,
          addedAt: now,
          trashedAt: null,
          deletedAt: null,
        })
        await appService.fs.upsertMeta({
          fileId: file.id,
          size: file.size,
          addedAt: now,
          usedAt: now,
        })
      }
      return files
    },

    async addTagToFile(fileId, tagName) {
      await appService.tags.add(fileId, tagName)
    },

    readTagsForFile: (fileId) => appService.tags.getForFile(fileId),
    readAllTagsWithCounts: () => appService.tags.getAll(),

    async renameTag(tagId, newName) {
      await appService.tags.rename(tagId, newName)
    },

    createDirectory: (name) => appService.directories.create(name),

    async moveFileToDirectory(fileId, dirId) {
      await appService.directories.moveFile(fileId, dirId)
    },

    async renameDirectory(dirId, newName) {
      await appService.directories.rename(dirId, newName)
    },

    readDirectoryPathForFile: (fileId) => appService.directories.getPathForFile(fileId),
    readAllDirectoriesWithCounts: () => appService.directories.getAll(),

    updateFileRecord: (update, opts) => appService.files.update(update, opts),

    readLocalObjectsForFile: (fileId) => appService.localObjects.getRefsForFile(fileId),

    async removeFsFile(fileId, type) {
      await appService.fs.removeFile({ id: fileId, type })
    },

    listFsFiles() {
      return appService.fs.listFiles()
    },

    getFsFileUri: (file, opts) => appService.fs.getFileUri(file, opts),

    setConnected(c) {
      connected = c
      sdk.setConnected(c)
      appService.connection.setState({ isConnected: c })
    },

    areServicesRunning() {
      return !scheduler.isPaused()
    },
  }
}
