import { logger } from '@siastorage/logger'
import type { PackedUploadRef, PinnedObjectRef, ShardProgress } from '../adapters/sdk'
import type { AppService, AppServiceInternal } from '../app/service'
import type { UploadSpeed } from '../app/stores'
import {
  PACKER_IDLE_TIMEOUT,
  PACKER_MAX_BATCH_DURATION,
  PACKER_MAX_SLABS,
  PACKER_POLL_INTERVAL,
  SAVE_BATCH_CONCURRENCY,
  SAVE_REMOVAL_DELAY_MS,
  SECTOR_SIZE,
  SLAB_FILL_THRESHOLD,
  SLAB_SIZE,
  STORAGE_FULL_POLL_INTERVAL,
  UPLOAD_DATA_SHARDS,
  UPLOAD_PARITY_SHARDS,
  UPLOAD_NETWORK_RETRY_BASE_DELAY,
  UPLOAD_NETWORK_RETRY_MAX_DELAY,
  UPLOAD_RETRY_BASE_DELAY,
  UPLOAD_RETRY_MAX_DELAY,
  UPLOAD_YIELD_POLL_MS,
} from '../config'
import { encodeFileMetadata } from '../encoding/fileMetadata'
import type { LocalObject } from '../encoding/localObject'
import { getErrorMessage, isSuspendedDbError } from '../lib/errors'
import { sealPinnedObject } from '../lib/localObjects'
import { retry } from '../lib/retry'
import { SlotPool } from '../lib/slotPool'
import { TransferSpeedTracker } from '../lib/transferSpeed'
import { uploadPeakBytes } from './transferMemoryBudget'
import { tidyCopies } from './localCopies'
import { RepeatSaveHold } from './repeatSaves'
import { uniqueId } from '../lib/uniqueId'
import type { FileQueryOpts } from '../db/operations/files'
import type { FileRecordRow } from '../types/files'

export type BatchFile = {
  fileId: string
  size: number
}

export type BatchInfo = {
  files: BatchFile[]
  totalSize: number
}

export function calculateFileProgress(
  batch: BatchInfo,
  batchProgress: number,
  fileId: string,
): number {
  const fileExists = batch.files.some((f) => f.fileId === fileId)
  if (!fileExists) return 0
  return batchProgress
}

export function calculateAllFileProgress(
  batch: BatchInfo,
  batchProgress: number,
): Record<string, number> {
  const result: Record<string, number> = {}
  for (const file of batch.files) {
    result[file.fileId] = batchProgress
  }
  return result
}

/** Platform-specific adapters for the upload system. */
export interface UploaderAdapters {
  /** The SDK reads the file itself, so no data streams through the bridge. */
  toFilePath: (uri: string) => string
  progressScheduler?: (cb: () => void) => void
}

/** A file queued for upload with its resolved URI and size. */
export type FileEntry = {
  fileId: string
  fileUri: string
  file: FileRecordRow
  size: number
}

/**
 * Mutable state for the current batch being packed.
 *
 * A batch accumulates files until a flush trigger fires:
 * - slab_threshold: current slab >=90% full and next file crosses boundary
 * - max_slabs: total slabs in batch reached PACKER_MAX_SLABS
 * - max_duration: batch has been open longer than PACKER_MAX_BATCH_DURATION
 * - idle_timeout: no new files for PACKER_IDLE_TIMEOUT after DB re-poll
 */
type BatchState = {
  batchId: string
  files: FileEntry[]
  /** Running total of all file sizes in this batch. */
  totalSize: number
  /** Number of complete slabs: floor(totalSize / SLAB_SIZE). */
  slabsFilled: number
  startedAt: number
  /** Timestamp of last successful packer.addPath(). */
  lastProcessedAt: number
  /** Accumulated wall-clock time spent suspended by iOS, excluded from duration checks. */
  suspendedMs: number
  /** Cumulative time spent in packer.addPath() calls (encoding + any mid-add slab uploads). */
  totalAddMs: number
  /** Number of packer.addPath() calls that triggered a slab upload (slabs increased). */
  slabUploadAdds: number
  /**
   * Running sum of uploaded-shard byte counts reported by the SDK's
   * per-shard progress callback. Divided by expected encoded size to
   * compute batch-level progress.
   */
  uploadedShardBytes: number
}

/** Recorded after each flush for efficiency analysis and testing. */
export type FlushRecord = {
  batchId: string
  reason: string
  fileCount: number
  totalSize: number
  slabsFilled: number
  /** Percentage of allocated slab capacity used: round(totalSize / ((slabsFilled+1) * SLAB_SIZE) * 100). */
  fillPercent: number
}

/**
 * Manages packing files into slab-aligned batches and uploading them.
 *
 * Files arrive via two paths:
 * 1. enqueue() — explicit queue from user actions (share sheet, manual upload)
 * 2. pollDB() — background scan of local-only files (camera roll sync)
 *
 * The async loop (runLoop) pulls files from both sources and feeds them to
 * processEntry(), which packs them into the current batch. Each packer.addPath()
 * call packs data into the current slab and uploads full slabs to the
 * network as they fill. When a flush trigger fires, finalize() uploads
 * the last partial slab and returns pinned objects.
 *
 * DB polling returns files ordered by createdAt ASC so files are processed
 * in the order they were added to the library. Photos arrive before their
 * thumbnails (which are generated asynchronously), naturally mixing large
 * and small files for efficient slab packing.
 *
 * Suspension signal policy: does NOT use the scheduler abort signal.
 * Coordinates with native packer state via internal _suspended flag and
 * dedicated suspend()/resume() methods that preserve batch state across
 * suspension. The scheduler signal would only stop the JS loop — it
 * couldn't reach the in-flight network I/O inside the packer.
 */
export class UploadManager {
  private app!: AppService
  private internal!: AppServiceInternal
  private adapters!: UploaderAdapters
  private progressThrottle: ((fileId: string, progress: number) => void) | null = null
  /** Native packed upload handle; null when no batch is open. */
  private packer: PackedUploadRef | null = null
  /** The batch currently being packed (accumulating files). */
  private batch: BatchState | null = null
  /** The batch currently being finalized/uploaded (after flush, before pin). */
  private uploadingBatch: BatchState | null = null
  /** Native packed upload handle for the batch being finalized; used by shutdown() to cancel. */
  private uploadingPacker: PackedUploadRef | null = null
  /** The `maxBufferedSlabs` each open packer was made with, for the memory budget. */
  private packerSlabs = 0
  private uploadingPackerSlabs = 0
  /**
   * Slabs chosen for a packer the SDK is still creating. Counted from the
   * moment they are chosen, so a download that reserves during
   * `uploadPacked` leaves room for them.
   */
  private openingSlabs = 0
  /** The flush now finalizing, pinning and recording `uploadingBatch`. */
  private flushing: Promise<void> | null = null
  /** Files added via enqueue() — processed before polled files. */
  private explicitQueue: FileEntry[] = []
  /**
   * The entries drainQueues() handed to processEntries(), and the index of
   * the first one not yet added. shutdown() clears those from the upload
   * store with the queues, or they would stay marked as uploading and
   * enqueue() would refuse them.
   */
  private draining: { entries: FileEntry[]; next: number } | null = null
  /**
   * Counts started loops. shutdown() and a quick initialize() can leave the
   * old loop inside an add while a new one starts, and the old one must stop
   * at its next check rather than go on adding its entries beside the new one.
   */
  private loopGeneration = 0
  /** Files discovered by pollDB() — processed after explicit queue. */
  private polledFiles: FileEntry[] = []
  /**
   * Files whose last upload attempt failed: how many attempts in a row have
   * failed, and when the poll may take the file again. Kept in memory and
   * cleared by shutdown(), so a relaunch or Cancel uploads tries every file
   * again at once.
   */
  private retries = new Map<string, { failures: number; retryAt: number; network: boolean }>()
  /**
   * Ids of files queued before initialize(), held saves released then among
   * them. The desktop daemon serves Finder while it signs in, and stays signed
   * out while offline, so a Finder save can be queued before the uploader has
   * an app to register it with. initialize() queues them through
   * `enqueueByIds`, which reads each file again, so one trashed in the
   * meantime is dropped rather than uploaded.
   */
  private early = new Set<string>()
  /** Finder saves held back because the file was saved again moments before. */
  private repeatSaves = new RepeatSaveHold((fileId) => {
    if (!this.app) {
      this.early.add(fileId)
      return
    }
    this.app.uploader.enqueueByIds([fileId]).catch((e) => {
      logger.warn('uploadManager', 'held_save_enqueue_failed', { fileId, error: e as Error })
    })
  })
  /**
   * Whether the indexer stopped answering while a file waited to retry a
   * network failure, as a failed account check or a poll skipped for want of
   * a connection shows. See checkNetworkBack().
   */
  private networkDown = false
  /** When the indexer last answered whether the account is full. */
  private storageCheckedAt = 0
  /** Whether the async loop is running; set false by shutdown() to exit. */
  private active = false
  /** Whether the loop is parked waiting for DB to become available. */
  private _suspended = false
  /** Resolves to unblock the loop when resume() is called. */
  private _resumeResolve: (() => void) | null = null
  /** Resolves the waitForWorkOrTimeout promise when wake() is called. */
  private wakeResolver: (() => void) | null = null
  /** Recorded flush events for efficiency analysis and testing. */
  private _flushHistory: FlushRecord[] = []
  /** Cumulative count of files passed to packer.addPath(). */
  private _packedCount = 0
  /** Cumulative bytes passed to packer.addPath(). */
  private _packedBytes = 0
  /** Cumulative count of files successfully pinned and saved. */
  private _uploadedCount = 0
  /** Cumulative bytes successfully pinned and saved. */
  private _uploadedBytes = 0
  private _shardBytes = 0
  /** Upload throughput, fed per shard (raw encoded bytes) across all active batches. */
  private speed = new TransferSpeedTracker()
  /** When resume() last ran; shards already in flight then carry suspension time. */
  private resumedAt = 0
  /** Last time the speed totals were persisted; throttles the per-shard write. */
  private speedPersistedAt = 0

  /** Connect dependencies and start the async processing loop. */
  initialize(app: AppService, internal: AppServiceInternal, adapters: UploaderAdapters): void {
    this.app = app
    this.internal = internal
    internal.transferBudget.trackUploads(() => this.heldBytes())
    this.adapters = adapters
    this.speedPersistedAt = Date.now()
    // Seed the speed average from the previous session's totals. seed()
    // merges, so shards that complete before this resolves are kept.
    void this.app.settings
      .getUploadSpeedStats()
      .then((stats) => {
        if (stats) this.speed.seed(stats)
      })
      .catch(() => {})
    this.progressThrottle = adapters.progressScheduler
      ? (() => {
          const pending = new Map<string, number>()
          let scheduled = false
          return (fileId: string, progress: number) => {
            pending.set(fileId, progress)
            if (!scheduled) {
              scheduled = true
              adapters.progressScheduler!(() => {
                scheduled = false
                for (const [id, p] of pending) {
                  this.app.uploads.update(id, { progress: p })
                }
                pending.clear()
              })
            }
          }
        })()
      : null
    this.startLoop()
    if (this.early.size > 0) {
      const ids = [...this.early]
      this.early.clear()
      app.uploader.enqueueByIds(ids).catch((e) => {
        logger.warn('uploadManager', 'early_enqueue_failed', {
          count: ids.length,
          error: e as Error,
        })
      })
    }
  }

  /**
   * Add files to the explicit queue and wake the loop. A file already queued,
   * packing or uploading is skipped, since adding it twice uploads and pins
   * it twice. Returns how many files it added.
   */
  enqueue(files: FileEntry[]): number {
    if (!this.app) {
      let added = 0
      for (const f of files) {
        if (this.early.has(f.fileId)) continue
        this.repeatSaves.drop(f.fileId)
        this.early.add(f.fileId)
        added++
      }
      return added
    }
    const fresh = this.notActive(files)
    if (fresh.length === 0) return 0
    // A held save asked for directly goes now, like a file waiting to retry.
    for (const f of fresh) this.repeatSaves.drop(f.fileId)
    // The explicit queue never waits on `retries`, so a file asked for
    // directly goes now. Dropping its count restarts the delay at the base if
    // this attempt fails too.
    for (const f of fresh) this.retries.delete(f.fileId)
    this.app.uploads.registerMany(
      fresh.map((f) => ({ id: f.fileId, size: f.size, kind: f.file.kind })),
    )
    this.explicitQueue.push(...fresh)
    this.wake()
    return fresh.length
  }

  /**
   * Takes a file off the upload queue unless a batch already holds it. A
   * file packing, packed, uploading or done is left alone, since its bytes
   * are already in a slab the batch sends, and the result is `held`. A file
   * queued or waiting to retry has its uploads-store entry removed, as
   * trashing does, and the result is `withdrawn`. The loop skips a queued
   * file whose entry is gone. A file the uploader has no entry for is
   * `absent`. The entry is checked and removed with no await between, so the
   * loop cannot start packing the file in between.
   *
   * A withdrawn file is off the queue until it is enqueued again, and the
   * poll takes it again only while auto-scan uploads are on.
   */
  withdraw(fileId: string): 'held' | 'withdrawn' | 'absent' {
    if (!this.app) {
      const queued = this.early.delete(fileId)
      return this.repeatSaves.drop(fileId) || queued ? 'withdrawn' : 'absent'
    }
    const status = this.app.uploads.getEntry(fileId)?.status
    // A Finder save held back for a repeat save has no uploads-store entry
    // yet, and dropping its hold takes it out of the uploader the same way.
    if (status === undefined) return this.repeatSaves.drop(fileId) ? 'withdrawn' : 'absent'
    if (status !== 'queued' && status !== 'error') return 'held'
    this.app.uploads.remove(fileId)
    this.retries.delete(fileId)
    this.repeatSaves.drop(fileId)
    return 'withdrawn'
  }

  /**
   * Records a Finder save of the file Finder names `stackId` as the version
   * `versionId`, and returns whether its upload is held because the file was
   * saved moments before. A version not held is the caller's to queue. See
   * RepeatSaveHold for when a held save is released.
   */
  holdSave(stackId: string, versionId: string): boolean {
    return this.repeatSaves.save(stackId, versionId)
  }

  /** Queues now any held save among `ids`, matched by version or by the file's stack id. */
  releaseHeldSaves(ids: string[]): void {
    this.repeatSaves.releaseNow(ids)
  }

  // Each file passed is taken once, so a list naming a file twice queues it once.
  private notActive(files: FileEntry[]): FileEntry[] {
    const taken = new Set(this.app.uploads.getActiveIds())
    return files.filter((f) => {
      if (taken.has(f.fileId)) return false
      taken.add(f.fileId)
      return true
    })
  }

  /**
   * Finalize the current batch: upload the last partial slab and pin objects.
   *
   * Full slabs are already uploaded during packer.addPath() calls, so finalize
   * only handles the remaining partial slab. Between the first add() and
   * pinObject there is a risk window where data is uploaded but not yet
   * pinned. Smaller batches reduce this exposure.
   *
   * Computes fillPercent — the fraction of allocated slab capacity used —
   * and records it in flushHistory. Higher fillPercent means less wasted
   * slab space (each partial slab is paid for in full on the Sia network).
   */
  async flush(
    reason: 'idle_timeout' | 'max_duration' | 'max_slabs' | 'slab_threshold' | 'manual' = 'manual',
  ): Promise<void> {
    if (!this.packer || !this.batch) {
      logger.debug('uploadManager', 'no_packer_to_flush')
      return
    }

    const batch = this.batch
    const packer = this.packer

    // Move batch/packer to uploading* so shutdown() can cancel them separately
    this.uploadingBatch = batch
    this.uploadingPacker = packer
    this.uploadingPackerSlabs = this.packerSlabs
    this.packer = null
    this.batch = null

    const durationMs = Date.now() - batch.startedAt
    const activeDurationMs = durationMs - batch.suspendedMs
    const slabCapacity = (batch.slabsFilled + 1) * SLAB_SIZE
    const fillPercent = Math.round((batch.totalSize / slabCapacity) * 100)

    this._flushHistory.push({
      batchId: batch.batchId,
      reason,
      fileCount: batch.files.length,
      totalSize: batch.totalSize,
      slabsFilled: batch.slabsFilled,
      fillPercent,
    })

    logger.info('uploadManager', 'batch_flush', {
      reason,
      batchId: batch.batchId,
      files: batch.files.length,
      totalSize: batch.totalSize,
      slabsFilled: batch.slabsFilled,
      fillPercent,
      durationMs,
      activeDurationMs,
      totalAddMs: batch.totalAddMs,
      slabUploadAdds: batch.slabUploadAdds,
    })

    const work = this.uploadBatch(batch, packer)
    this.flushing = work
    await work
    if (this.flushing === work) this.flushing = null
  }

  private async uploadBatch(batch: BatchState, packer: PackedUploadRef): Promise<void> {
    try {
      const fileIds = batch.files.map((f) => f.fileId)
      this.app.uploads.setBatchUploading(fileIds, batch.batchId)

      const finalizeStart = Date.now()
      const pinnedObjects = await packer.finalize()
      logger.info('uploadManager', 'batch_finalized', {
        batchId: batch.batchId,
        objects: pinnedObjects.length,
        finalizeMs: Date.now() - finalizeStart,
      })

      const saveStart = Date.now()
      const successfulFileIds = await this.saveBatchObjects(batch, pinnedObjects)
      logger.info('uploadManager', 'batch_completed', {
        batchId: batch.batchId,
        files: successfulFileIds.length,
        saveMs: Date.now() - saveStart,
      })
    } catch (e) {
      const message = getErrorMessage(e)
      logger.error('uploadManager', 'batch_finalize_error', {
        batchId: batch.batchId,
        error: e as Error,
      })

      for (const entry of batch.files) {
        this.failEntry(entry.fileId, e, message, 'network')
      }
    } finally {
      this.uploadingBatch = null
      this.uploadingPacker = null
    }
  }

  /** Stop the loop, cancel in-flight uploads, and clean up upload state. */
  async shutdown(): Promise<void> {
    this.active = false
    if (this._resumeResolve) {
      this._resumeResolve()
      this._resumeResolve = null
    }

    if (this.packer) {
      logger.info('uploadManager', 'batch_cancel', {
        batchId: this.batch?.batchId,
      })
      try {
        this.packer.cancel()
      } catch (e) {
        logger.debug('uploadManager', 'batch_cancel_error', {
          error: e as Error,
        })
      }
    }
    if (this.uploadingPacker) {
      logger.info('uploadManager', 'uploading_batch_cancel', {
        batchId: this.uploadingBatch?.batchId,
      })
      try {
        this.uploadingPacker.cancel()
      } catch (e) {
        logger.debug('uploadManager', 'uploading_batch_cancel_error', {
          error: e as Error,
        })
      }
    }

    const idsToRemove: string[] = []
    if (this.batch) {
      for (const entry of this.batch.files) idsToRemove.push(entry.fileId)
    }
    for (const entry of this.explicitQueue) idsToRemove.push(entry.fileId)
    for (const entry of this.polledFiles) idsToRemove.push(entry.fileId)
    if (this.draining) {
      const { entries, next } = this.draining
      for (const entry of entries.slice(next)) idsToRemove.push(entry.fileId)
      this.draining = null
    }
    // A batch pinning when shutdown ran can still be in the drain's remainder,
    // since `next` moves only once its flush returns. Its files stay
    // registered until the flush ends, so nothing enqueues them again meanwhile.
    const uploading = new Set(this.uploadingBatch?.files.map((entry) => entry.fileId) ?? [])
    const idle = idsToRemove.filter((id) => !uploading.has(id))
    if (idle.length > 0) {
      this.app.uploads.removeMany(idle)
    }
    this.explicitQueue = []
    this.polledFiles = []
    this.early.clear()
    this.retries.clear()
    // Like the retry schedule, so the next loop's poll uploads a held save at once.
    this.repeatSaves.clear()
    this.packer = null
    this.batch = null
    this.wake()

    // Once finalize has returned, cancel() no longer stops a flush, which goes
    // on pinning and recording the batch. A restarted uploader polling before
    // that finishes would find the files without objects rows and upload them
    // again, so shutdown waits for it. Everything else is cleared before the
    // wait, so a file enqueued during it stays queued for the next loop.
    await this.flushing?.catch(() => {})
    // A finalize or pin that failed during the wait scheduled a retry after
    // `retries` was cleared, and a restart tries every file at once.
    for (const id of uploading) this.retries.delete(id)
    // A file whose pin failed during the wait can have been enqueued again,
    // and removing its registration would let the next poll queue it twice.
    const requeued = new Set(this.explicitQueue.map((entry) => entry.fileId))
    const pinned = [...uploading].filter((id) => !requeued.has(id))
    if (pinned.length > 0) this.app.uploads.removeMany(pinned)
  }

  // Non-blocking. Sets the flag and wakes the loop, which parks itself at
  // the top of its next iteration. Returns Promise<void> for the
  // SuspensionAdapters interface but resolves at once: the DB gate holds
  // any statement the loop issues after this, so the suspend flow need not
  // wait for the loop to reach its park point, even mid-way through a slow
  // file.
  suspend(): Promise<void> {
    logger.info('uploadManager', 'suspending')
    this._suspended = true
    // Checkpoint the speed totals: backgrounding is when the OS may kill
    // the process, and the settings store is key-value, not the gated DB.
    this.persistSpeedStats(true)
    this.wake()
    return Promise.resolve()
  }

  resume(): void {
    if (!this._suspended) return
    logger.info('uploadManager', 'resuming')
    this.resumedAt = Date.now()
    this._suspended = false
    if (this._resumeResolve) {
      this._resumeResolve()
      this._resumeResolve = null
    }
  }

  get isSuspended(): boolean {
    return this._suspended
  }

  /** Whether initialize() has run since the manager was made or reset. */
  get initialized(): boolean {
    return this.app != null
  }

  /** What the open packers may peak at, which downloads leave room for. */
  private heldBytes(): number {
    return (
      (this.packer ? uploadPeakBytes(this.packerSlabs) : 0) +
      (this.openingSlabs > 0 ? uploadPeakBytes(this.openingSlabs) : 0) +
      (this.uploadingPacker ? uploadPeakBytes(this.uploadingPackerSlabs) : 0)
    )
  }

  /**
   * Snapshot of internal state for diagnostic logging at suspension time.
   * Crash investigations need to know what the manager was doing — e.g.
   * mid-finalize of a large batch or mid-pack of a big video can hold
   * disk I/O past iOS's grace window regardless of signal plumbing.
   */
  getDiagnostics(): {
    isSuspended: boolean
    batchId: string | null
    filesInBatch: number
    hasPacker: boolean
    finalizing: boolean
  } {
    return {
      isSuspended: this._suspended,
      batchId: this.batch?.batchId ?? null,
      filesInBatch: this.batch?.files.length ?? 0,
      hasPacker: this.packer !== null,
      finalizing: this.uploadingPacker !== null,
    }
  }

  private async waitForResume(): Promise<void> {
    if (!this._suspended) return
    return new Promise<void>((resolve) => {
      this._resumeResolve = resolve
    })
  }

  /**
   * Real failure → setError (shown on the status pill). DB suspension →
   * remove the entry so pollDB can re-register it on resume (getActiveIds
   * would otherwise exclude it).
   *
   * A real failure also delays the file's next attempt, doubling with each
   * failure in a row. The poll takes a failed file again as soon as it
   * fails, so without the delay a file that keeps failing is packed and
   * sent over and over with no pause. A failed add waits longest, since an
   * add fails on a file whose bytes cannot be read. An add also uploads
   * each slab it fills, and the SDK's errors do not tell a failed slab
   * upload from an unreadable file, so a large file that meets a network
   * error mid-add waits on that longer schedule too. A failed pin or batch
   * send fails on the network and waits at most a couple of minutes, which
   * keeps short the window in which another device's newer version can sync
   * down first. The schedule is in memory, so a restart tries every file at
   * once, and the poll makes every file due when the connection comes back.
   */
  private failEntry(
    fileId: string,
    error: unknown,
    message: string,
    retry: 'add' | 'network' = 'add',
  ): void {
    if (isSuspendedDbError(error)) {
      this.app.uploads.remove(fileId)
    } else {
      this.app.uploads.setError(fileId, message)
      const [base, max] =
        retry === 'add'
          ? [UPLOAD_RETRY_BASE_DELAY, UPLOAD_RETRY_MAX_DELAY]
          : [UPLOAD_NETWORK_RETRY_BASE_DELAY, UPLOAD_NETWORK_RETRY_MAX_DELAY]
      const failures = (this.retries.get(fileId)?.failures ?? 0) + 1
      const delay = Math.min(max, base * 2 ** (failures - 1))
      this.retries.set(fileId, {
        failures,
        retryAt: Date.now() + delay,
        network: retry === 'network',
      })
      logger.info('uploadManager', 'file_retry_scheduled', {
        fileId,
        failures,
        delayMs: delay,
        retry,
      })
    }
  }

  /** Whether a file waits out the delay after a failed pin or batch send. */
  private waitingOnNetwork(): boolean {
    const now = Date.now()
    return [...this.retries.values()].some((r) => r.network && r.retryAt > now)
  }

  /**
   * While a file waits to retry a network failure, asks the indexer for the
   * account on each poll. A failed answer marks the network down, and the
   * first answer after one makes every waiting file due, so a device back
   * online tries them at once instead of at the end of their delays. No
   * platform clears isConnected when the network drops, so this check is how
   * the uploader sees an outage end. A pin that keeps failing while the
   * indexer still answers resets nothing and keeps its delay.
   */
  private async checkNetworkBack(): Promise<void> {
    if (!this.networkDown && !this.waitingOnNetwork()) return
    try {
      await this.app.account()
    } catch {
      this.networkDown = true
      return
    }
    if (!this.networkDown) return
    this.networkDown = false
    logger.info('uploadManager', 'network_back', { waiting: this.retries.size })
    for (const r of this.retries.values()) {
      r.failures = 0
      r.retryAt = 0
    }
  }

  /**
   * Files still waiting out the delay after a failed upload, which the poll
   * leaves alone. A file trashed or deleted since it failed has left the
   * uploads store, and its schedule is dropped here.
   */
  private waitingToRetry(): string[] {
    const now = Date.now()
    const waiting: string[] = []
    for (const [id, r] of this.retries) {
      if (!this.app.uploads.getEntry(id)) this.retries.delete(id)
      else if (r.retryAt > now) waiting.push(id)
    }
    return waiting
  }

  /**
   * Whether a queued file was trashed or deleted before it was packed, or
   * is already in a batch. Trashing and deleting take a file out of the
   * uploads store, and every file the loop takes was registered there when
   * it was queued, so a missing entry means the file is no longer wanted.
   * Skipping it keeps a trashed file from taking a place in the batch and an
   * upload.
   *
   * `withdraw` removes an entry but leaves the file's FileEntry in the
   * queues, so a file withdrawn and enqueued again can be queued twice. Both
   * callers set the status to `packing` right after this check, with no
   * await between, so the second of the two is skipped rather than packed
   * and pinned a second time.
   */
  private dropped(entry: FileEntry): boolean {
    const status = this.app.uploads.getEntry(entry.fileId)?.status
    if (status === 'queued' || status === 'error') return false
    logger.info('uploadManager', 'file_dropped', { fileId: entry.fileId, status })
    return true
  }

  get currentBatch(): {
    batchId: string
    files: { fileId: string; name: string; size: number }[]
  } | null {
    if (!this.batch) return null
    return {
      batchId: this.batch.batchId,
      files: this.batch.files.map((f) => ({
        fileId: f.fileId,
        name: f.file?.name ?? f.fileId,
        size: f.size,
      })),
    }
  }

  get flushHistory(): FlushRecord[] {
    return this._flushHistory
  }

  get packedCount(): number {
    return this._packedCount
  }

  get packedBytes(): number {
    return this._packedBytes
  }

  get uploadedCount(): number {
    return this._uploadedCount
  }

  get uploadedBytes(): number {
    return this._uploadedBytes
  }

  /**
   * Encoded bytes sent to hosts this session. It rises while a large file is
   * still uploading, before `packedBytes` or `uploadedBytes` move, which
   * happens only once a whole file is added or pinned.
   */
  get shardBytes(): number {
    return this._shardBytes
  }

  /**
   * Running-average upload throughput over in-flight upload time (queue
   * and packing gaps excluded), persisted across sessions, or null until
   * enough transfer has been measured. rawBps counts encoded bytes on the
   * wire; fileBps scales down by the parity overhead to match the file
   * sizes the user sees.
   */
  uploadSpeed(): UploadSpeed | null {
    const rawBps = this.speed.bytesPerSecond()
    if (rawBps == null) return null
    return {
      rawBps,
      fileBps: (rawBps * UPLOAD_DATA_SHARDS) / (UPLOAD_DATA_SHARDS + UPLOAD_PARITY_SHARDS),
    }
  }

  /** Persist the speed totals, throttled unless force is set. */
  private persistSpeedStats(force = false): void {
    // Suspension can run before initialize() wires the app (pre-auth).
    if (!this.app) return
    const now = Date.now()
    if (!force && now - this.speedPersistedAt < 30_000) return
    this.speedPersistedAt = now
    void this.app.settings.setUploadSpeedStats(this.speed.snapshot()).catch(() => {})
  }

  /** Full state reset for test isolation. */
  reset(): void {
    this.active = false
    this.wake()
    this.packer = null
    this.batch = null
    this.uploadingBatch = null
    this.uploadingPacker = null
    this.explicitQueue = []
    this.polledFiles = []
    this.early.clear()
    this.retries.clear()
    this.repeatSaves.clear()
    this.app = null!
    this.internal = null!
    this._flushHistory = []
    this._packedCount = 0
    this._packedBytes = 0
    this._uploadedCount = 0
    this._uploadedBytes = 0
    this._shardBytes = 0
    this.speed.reset()
    this.resumedAt = 0
  }

  /**
   * Test-only: feed files directly into processEntry(), bypassing the
   * async loop. Allows deterministic control over file order and timing.
   */
  async __testProcessFiles(files: FileEntry[]): Promise<void> {
    this.app.uploads.registerMany(
      files.map((f) => ({ id: f.fileId, size: f.size, kind: f.file.kind })),
    )
    for (const file of files) {
      await this.processEntry(file)
    }
  }

  /**
   * Adjust the current batch for time spent suspended by iOS. Called when
   * AppState transitions to 'active'. Adds the gap since the last activity
   * to suspendedMs so it is excluded from the max_duration check.
   */
  adjustBatchForSuspension(): void {
    if (!this.batch) return
    const now = Date.now()
    const ref = this.batch.lastProcessedAt > 0 ? this.batch.lastProcessedAt : this.batch.startedAt
    const gap = now - ref
    this.batch.suspendedMs += gap
    this.batch.lastProcessedAt = now
  }

  private drainQueues(first: FileEntry): FileEntry[] {
    const entries = [first]
    for (;;) {
      const next = this.explicitQueue.shift() ?? this.polledFiles.shift() ?? undefined
      if (!next) break
      entries.push(next)
    }
    return entries
  }

  private startLoop(): void {
    if (this.active) return
    this.active = true
    const generation = ++this.loopGeneration
    this.runLoop(generation).catch((e) => {
      logger.error('uploadManager', 'loop_error', { error: e as Error })
    })
  }

  private isCurrent(generation: number): boolean {
    return this.active && this.loopGeneration === generation
  }

  /**
   * Main async loop. Pulls files from explicitQueue (priority) then
   * polledFiles, packing each into the current batch via processEntry().
   *
   * When both queues are empty:
   * - If a batch exists: poll DB, then idle-wait. On timeout, re-poll
   *   once more (to catch files created during the wait), then flush.
   * - If no batch: wait for PACKER_POLL_INTERVAL before re-polling.
   *
   * The idle-wait is cancelable via wake() so new enqueue() calls
   * or shutdown() take effect immediately.
   */
  private async runLoop(generation: number): Promise<void> {
    while (this.isCurrent(generation)) {
      if (this._suspended) {
        await this.waitForResume()
        if (!this.isCurrent(generation)) break
        continue
      }

      if (this.app.sync.getState().syncGateStatus === 'active') {
        logger.debug('uploadManager', 'skipped', { reason: 'sync_gate_active' })
        await this.waitForWorkOrTimeout(PACKER_POLL_INTERVAL, generation)
        continue
      }

      // A file enqueued directly, such as a Finder save, would otherwise be
      // packed and sent while the account is full, and fail. It stays queued
      // until the account has room. An answer older than the check interval
      // is asked again whichever way it went, since the account can fill
      // between two checks.
      if (this.explicitQueue.length > 0) {
        // Every enqueue wakes the loop, so a folder of Finder saves would
        // otherwise ask the indexer once per file.
        const checkedRecently = Date.now() - this.storageCheckedAt < STORAGE_FULL_POLL_INTERVAL
        const stillFull = checkedRecently
          ? this.app.uploads.getState().storageFull
          : await this.isStorageFull()
        if (!this.isCurrent(generation)) break
        if (stillFull) {
          await this.waitForWorkOrTimeout(STORAGE_FULL_POLL_INTERVAL, generation)
          continue
        }
      }

      const next = this.explicitQueue.shift() ?? this.polledFiles.shift() ?? null

      if (next) {
        await this.processEntries(this.drainQueues(next), generation)
        continue
      }

      // A restart can start a new loop during any await here. After each one
      // an old loop stops, rather than waiting or flushing on the new loop's
      // batch.
      const storageFull = await this.isStorageFull()
      if (!this.isCurrent(generation)) break
      if (storageFull) {
        await this.waitForWorkOrTimeout(STORAGE_FULL_POLL_INTERVAL, generation)
        continue
      }

      const newFiles = await this.pollDB(generation)
      if (!this.isCurrent(generation)) break
      if (newFiles > 0) {
        continue
      }

      if (this.batch) {
        const result = await this.waitForWorkOrTimeout(PACKER_IDLE_TIMEOUT, generation)
        if (result === 'timeout') {
          // Re-poll before flushing — other services (syncNewPhotos, etc.)
          // may have created file records during the idle wait.
          const newFilesBeforeFlush = await this.pollDB(generation)
          if (!this.isCurrent(generation)) break
          if (newFilesBeforeFlush > 0) continue
          // shutdown() or suspend() can land during that poll, and either
          // one leaves the batch for a later loop to flush or cancel.
          if (!this.active || this._suspended) continue
          await this.flush('idle_timeout')
        }
      } else {
        await this.waitForWorkOrTimeout(PACKER_POLL_INTERVAL, generation)
      }
    }
  }

  /**
   * Pack a single file into the current batch.
   *
   * Before adding, two pre-flush checks run:
   * 1. Threshold flush: if the current slab is >=90% full and this file
   *    would cross into a new slab, flush now to avoid wasting the
   *    well-filled slab by continuing to accumulate.
   * 2. Oversized pre-flush: if this file is larger than SLAB_SIZE and
   *    adding it would push the batch past PACKER_MAX_SLABS, flush the
   *    existing batch first so the oversized file gets its own batch.
   *
   * After adding, if slabsFilled >= PACKER_MAX_SLABS, flush immediately.
   *
   * A restart can start a new loop while this one waits on the SDK. Once
   * `generation` is no longer current, the batch and packer belong to the new
   * loop, so after every wait this returns without touching them, and a
   * failure from the old packer is not recorded against the file. With no
   * generation, as from `__testProcessFiles`, no loop owns the batch.
   */
  private async processEntry(entry: FileEntry, generation?: number): Promise<void> {
    const stale = () => generation !== undefined && !this.isCurrent(generation)
    let needsRollback = false
    try {
      if (this.batch && this.shouldFlushBeforeAdding(entry.size)) {
        await this.flush('slab_threshold')
        if (stale()) return
      }

      // Oversized file pre-flush: if the batch already has files and adding
      // this large file would exceed max slabs, flush the existing batch first.
      // Only triggers for files > SLAB_SIZE to avoid splitting normal accumulation.
      if (this.batch && this.batch.files.length > 0 && entry.size > SLAB_SIZE) {
        const projectedSlabs = Math.floor((this.batch.totalSize + entry.size) / SLAB_SIZE)
        if (projectedSlabs >= PACKER_MAX_SLABS) {
          await this.flush('max_slabs')
          if (stale()) return
        }
      }

      if (!this.packer) {
        const sdk = this.internal.requireSdk()
        const batchId = uniqueId()
        logger.info('uploadManager', 'packer_create', { batchId })
        const batch: BatchState = {
          batchId,
          files: [],
          totalSize: 0,
          slabsFilled: 0,
          startedAt: Date.now(),
          lastProcessedAt: 0,
          suspendedMs: 0,
          totalAddMs: 0,
          slabUploadAdds: 0,
          uploadedShardBytes: 0,
        }
        const slabs = this.internal.transferBudget.uploadSlabs()
        this.openingSlabs = slabs
        let packer: PackedUploadRef
        try {
          packer = await sdk.uploadPacked({
            dataShards: UPLOAD_DATA_SHARDS,
            parityShards: UPLOAD_PARITY_SHARDS,
            maxBufferedSlabs: slabs,
            shardUploaded: {
              progress: (p) => this.onShardUploaded(batch, p),
            },
          })
        } finally {
          // Nothing awaits between here and `packerSlabs` below, so the slabs
          // stay counted without a gap.
          this.openingSlabs = 0
        }
        if (stale()) {
          packer.cancel()
          return
        }
        this.batch = batch
        this.packer = packer
        this.packerSlabs = slabs
      }

      // Checked after the flushes and the packer open above, any of which can
      // wait on the network long enough for the file to be trashed.
      if (this.dropped(entry)) return
      this.app.uploads.setStatus(entry.fileId, 'packing')
      logger.debug('uploadManager', 'file_packing', {
        fileId: entry.fileId,
        size: entry.size,
        batchId: this.batch!.batchId,
      })

      // Add to batch state BEFORE packer.addPath() so onProgress can
      // distribute progress to this file while data streams to the network.
      this.batch!.files.push(entry)
      this.batch!.totalSize += entry.size
      needsRollback = true

      const path = this.adapters.toFilePath(entry.fileUri)
      const t0 = Date.now()
      await this.packer.addPath(path)
      if (stale()) return
      needsRollback = false
      const addMs = Date.now() - t0
      const slabsBefore = this.batch!.slabsFilled
      this.recordAdd(entry, addMs)
      logger.debug('uploadManager', 'file_added', {
        fileId: entry.fileId,
        size: entry.size,
        batchId: this.batch!.batchId,
        addMs,
        slabsBefore,
        slabsAfter: this.batch!.slabsFilled,
      })

      if (this.shouldFlushDueToLimits()) {
        await this.flush('max_slabs')
      }
    } catch (e) {
      if (stale()) return
      if (needsRollback && this.batch) {
        const idx = this.batch.files.indexOf(entry)
        if (idx !== -1) {
          this.batch.files.splice(idx, 1)
          this.batch.totalSize -= entry.size
        }
      }
      const message = getErrorMessage(e)
      logger.error('uploadManager', 'file_process_error', {
        fileId: entry.fileId,
        error: e as Error,
      })
      this.failEntry(entry.fileId, e, message)
      // Keep this.packer / this.batch alive — the SDK leaves the packer
      // usable after add() errors, so subsequent entries continue in the
      // same batch instead of orphaning already-successful adds.
    }
  }

  /**
   * Process entries with pipelined packer.addPath() calls. The SDK serializes
   * the actual pack+upload work, but firing multiple adds overlaps reader
   * creation and FFI call setup with the previous call's I/O.
   *
   * Each iteration either:
   * - Falls back to processEntry (creates packer, runs pre-flush checks)
   * - Fires a window of adds concurrently, awaiting in order
   *
   * computeWindowEnd simulates adding files to determine how many can
   * be added before a threshold/max_slabs flush would trigger.
   */
  private async processEntries(entries: FileEntry[], generation: number): Promise<void> {
    const draining = { entries, next: 0 }
    this.draining = draining
    let i = 0

    while (i < entries.length && this.isCurrent(generation) && !this._suspended) {
      await this.yieldToUserDownloads(generation)
      if (!this.isCurrent(generation) || this._suspended) break
      while (i < entries.length && this.dropped(entries[i])) i++
      if (i === entries.length) break
      // computeWindowEnd needs a packer+batch — when neither exists or
      // when the next file would trigger a pre-flush, fall back to
      // processEntry which handles packer creation and pre-flush checks.
      const windowEnd = this.packer && this.batch ? this.computeWindowEnd(entries, i) : i

      if (windowEnd === i) {
        await this.processEntry(entries[i], generation)
        i++
      } else {
        await this.processWindow(entries, i, windowEnd, generation)
        i = windowEnd
      }
      draining.next = i
      if (!this.isCurrent(generation)) break

      if (this.batchExceedsDuration()) {
        await this.flush('max_duration')
      }
    }

    // Re-queue unprocessed entries so they're picked up on resume.
    // drainQueues() already removed them from the original queues.
    if (this._suspended && i < entries.length && this.isCurrent(generation)) {
      this.explicitQueue.unshift(...entries.slice(i))
    }
    if (this.draining === draining) this.draining = null
  }

  /**
   * Waits while the memory budget asks uploads to give way to a download the
   * user is waiting on. Only between adds: a file the SDK is already encoding
   * keeps going, however many slabs it spans.
   */
  private async yieldToUserDownloads(generation: number): Promise<void> {
    if (!this.internal.transferBudget.uploadShouldWait()) return
    logger.info('uploadManager', 'yield_to_downloads')
    while (
      this.internal.transferBudget.uploadShouldWait() &&
      this.isCurrent(generation) &&
      !this._suspended
    ) {
      await new Promise((resolve) => setTimeout(resolve, UPLOAD_YIELD_POLL_MS))
    }
  }

  /**
   * Fire packer.addPath() for entries[from..end) concurrently, then settle
   * each in order, updating batch state as each completes.
   *
   * finalize() returns one object per successful add, in call order, and
   * flush() pairs them with batch.files by position. So every add that was
   * fired is settled here, even after an earlier one fails or the manager is
   * suspended, and a failed add leaves batch.files. An entry left in the batch
   * after its add failed would shift every later file onto the object of the
   * file before it.
   */
  private async processWindow(
    entries: FileEntry[],
    from: number,
    end: number,
    generation: number,
  ): Promise<void> {
    const packer = this.packer!
    const batch = this.batch!

    const inflight = []
    for (let j = from; j < end; j++) {
      // Stop launching new packer.addPath() calls on shutdown or suspension.
      if (!this.isCurrent(generation) || this._suspended) break
      const entry = entries[j]
      if (this.dropped(entry)) continue
      this.app.uploads.setStatus(entry.fileId, 'packing')
      logger.debug('uploadManager', 'file_packing', {
        fileId: entry.fileId,
        size: entry.size,
        batchId: batch.batchId,
      })
      // Add to batch state before packer.addPath() so onProgress can
      // distribute progress while data streams to the network.
      batch.files.push(entry)
      batch.totalSize += entry.size
      const promise = packer.addPath(this.adapters.toFilePath(entry.fileUri))
      // A shutdown ends the loop below early, and the adds it leaves
      // unawaited reject once the packer is cancelled.
      promise.catch(() => {})
      inflight.push({ entry, promise })
    }

    // Settle each add in order. The SDK serializes the actual work, so an
    // add's time, from when the loop reaches it to when it settles, covers
    // that file's processing and any slab upload.
    for (const { entry, promise } of inflight) {
      const t1 = Date.now()
      const failure = await promise.then(
        () => null,
        (e: unknown) => ({ error: e }),
      )
      // Shutdown cancels the packer and drops the batch, so nothing is left
      // to keep in step with.
      if (!this.isCurrent(generation) || this.batch !== batch) break
      if (failure) {
        const idx = batch.files.indexOf(entry)
        if (idx !== -1) {
          batch.files.splice(idx, 1)
          batch.totalSize -= entry.size
        }
        logger.error('uploadManager', 'file_process_error', {
          fileId: entry.fileId,
          error: failure.error as Error,
        })
        // The SDK leaves the packer usable after an add fails, so the
        // batch carries on with the adds that succeeded.
        this.failEntry(entry.fileId, failure.error, getErrorMessage(failure.error))
        continue
      }
      const addMs = Date.now() - t1
      const slabsBefore = batch.slabsFilled
      this.recordAdd(entry, addMs)
      logger.debug('uploadManager', 'file_added', {
        fileId: entry.fileId,
        size: entry.size,
        batchId: batch.batchId,
        addMs,
        slabsBefore,
        slabsAfter: batch.slabsFilled,
      })
    }

    if (this.isCurrent(generation) && !this._suspended && this.shouldFlushDueToLimits()) {
      await this.flush('max_slabs')
    }
  }

  /**
   * How many entries starting at `from` can be added to the current batch
   * without triggering a threshold or max_slabs flush. Returns the
   * exclusive end index, capped at from + 200.
   */
  private computeWindowEnd(entries: FileEntry[], from: number): number {
    let simulatedSize = this.batch!.totalSize
    const cap = Math.min(from + 200, entries.length)

    for (let j = from; j < cap; j++) {
      const size = entries[j].size
      const currentSlabs = Math.floor(simulatedSize / SLAB_SIZE)
      const newSlabs = Math.floor((simulatedSize + size) / SLAB_SIZE)
      const fillPct = (simulatedSize % SLAB_SIZE) / SLAB_SIZE

      // Would trigger threshold flush
      if (fillPct >= SLAB_FILL_THRESHOLD && newSlabs > currentSlabs) return j
      // Would trigger oversized pre-flush
      if (size > SLAB_SIZE && newSlabs >= PACKER_MAX_SLABS) return j

      simulatedSize += size

      // Hit max_slabs — include this file but stop the window
      if (Math.floor(simulatedSize / SLAB_SIZE) >= PACKER_MAX_SLABS) return j + 1
    }

    return cap
  }

  /**
   * Returns true if the account has no remaining storage, and records the
   * answer for the status line. A check that cannot reach the indexer leaves
   * the last answer in place.
   */
  private async isStorageFull(): Promise<boolean> {
    const lastAnswer = this.app.uploads.getState().storageFull
    if (!this.app.connection.getState().isConnected) return lastAnswer
    try {
      const account = await this.app.account()
      const full = account.remainingStorage === 0n
      if (full) logger.warn('uploadManager', 'storage_full')
      this.storageCheckedAt = Date.now()
      this.app.uploads.setStorageFull(full)
      return full
    } catch {
      return lastAnswer
    }
  }

  /**
   * Removes the failed entries of files the poll would no longer take, along
   * with their retry schedules. A file whose local copy is gone or one
   * uploaded from elsewhere is never tried again, and its failed entry would
   * otherwise stay in the status for good. The check uses the poll's own
   * filter, so a version that keeps failing still shows as failed after a
   * newer version replaces it.
   */
  private async dropFailedNotTaken(indexerURL: string): Promise<void> {
    const failed = Object.values(this.app.uploads.getState().uploads)
      .filter((u) => u.status === 'error')
      .map((u) => u.id)
    if (failed.length === 0) return
    const taken = await this.app.files.query(this.notUploadedQuery(indexerURL, { ids: failed }))
    const keep = new Set(taken.map((f) => f.id))
    // An enqueue during the query can replace a failed entry with a queued
    // one, which stays.
    const gone = failed.filter(
      (id) => !keep.has(id) && this.app.uploads.getEntry(id)?.status === 'error',
    )
    if (gone.length === 0) return
    this.app.uploads.removeMany(gone)
    for (const id of gone) this.retries.delete(id)
  }

  /**
   * Every file and thumbnail with a local copy and no object on `indexerURL`,
   * which is what the uploader sends. Older versions are included. A version
   * edited here can be replaced before it uploads, by a newer save here or
   * by another device's version syncing down, and its local copy is then the
   * only one. The version history on other devices lacks it until it
   * uploads, and eviction keeps the copy for good.
   */
  private notUploadedQuery(
    indexerURL: string,
    opts: Pick<FileQueryOpts, 'limit' | 'excludeIds' | 'ids'>,
  ): FileQueryOpts {
    return {
      ...opts,
      order: 'ASC',
      pinned: { indexerURL, isPinned: false },
      fileExistsLocally: true,
      includeThumbnails: true,
      includeOldVersions: true,
    }
  }

  /**
   * Query DB for local-only files not yet being uploaded. Excludes files
   * already registered as active uploads at the SQL level so the LIMIT
   * returns actually-available files rather than re-fetching active ones.
   * Returns files ordered by createdAt ASC so photos are processed before
   * their thumbnails, naturally mixing sizes for efficient slab packing.
   *
   * @returns Files waiting in either queue. That counts a file enqueue() added
   *   while the poll ran, whose wake() found no waiter and would otherwise be
   *   left for the next poll interval.
   */
  private async pollDB(generation: number): Promise<number> {
    if (!this.app.connection.getState().isConnected) {
      logger.debug('uploadManager', 'poll_skipped', { reason: 'not_connected' })
      if (this.waitingOnNetwork()) this.networkDown = true
      return 0
    }
    await this.checkNetworkBack()

    const autoScan = await this.app.settings.getAutoScanUploads()
    if (!autoScan) {
      logger.debug('uploadManager', 'poll_skipped', { reason: 'auto_scan_off' })
      return 0
    }

    try {
      const activeIds = [
        ...this.app.uploads.getActiveIds(),
        ...this.waitingToRetry(),
        ...this.repeatSaves.heldIds(),
      ]
      const indexerURL = await this.app.settings.getIndexerURL()
      await this.dropFailedNotTaken(indexerURL)
      const candidateFiles = await this.app.files.query(
        this.notUploadedQuery(indexerURL, {
          limit: 200,
          excludeIds: activeIds.length > 0 ? activeIds : undefined,
        }),
      )

      const newEntries: FileEntry[] = []
      for (const file of candidateFiles) {
        const fileUri = await this.app.fs.getFileUri(file)
        if (!fileUri) continue
        // An empty file can never upload: the network rejects an object with
        // zero slabs, so an enqueued one re-fails every poll. Removing the
        // copy is what drops it, since every fs-backed query (this poll,
        // unuploaded counts, pacing backlog) keys off the fs row. Both sizes
        // must read zero: a recorded 0 can be stale, and an unreadable meta
        // row would delete real bytes if it counted as zero.
        if (file.size === 0) {
          const meta = await this.app.fs.readMeta(file.id).catch(() => null)
          if (meta?.size === 0) {
            logger.warn('uploadManager', 'empty_file_marked_lost', {
              fileId: file.id,
              name: file.name,
            })
            // The file may be an older version, and stamping it now would
            // rank it above the version that replaced it and make it current.
            await this.app.files.update(
              { id: file.id, lostReason: 'Empty file' },
              { updatedAt: 'preserve' },
            )
            await this.app.fs.removeFile({ id: file.id, type: file.type })
            continue
          }
        }
        newEntries.push({ fileId: file.id, fileUri, file, size: file.size })
      }

      // Trashing a file takes it out of the uploads store, which does nothing
      // for a candidate this poll has not registered yet. A file trashed or
      // deleted while the loop above read local copies is dropped here, so
      // it is not packed and sent.
      const gone = new Set(
        (await this.app.files.getByIds(newEntries.map((e) => e.fileId)))
          .filter((f) => f.trashedAt !== null || f.deletedAt !== null)
          .map((f) => f.id),
      )
      const stillWanted = newEntries.filter((e) => !gone.has(e.fileId))

      // A shutdown during the query, such as Cancel uploads, cleared the
      // uploads store. Registering now would show these files as queued with
      // no loop left to take them, and the next loop's poll finds them again.
      if (!this.isCurrent(generation)) return 0
      // activeIds was read before the query, and enqueue() can take a file
      // while the query runs. Checked again here, with no await before the
      // register, so a file is never in both queues.
      //
      // A Finder save can also be held while the query runs, and a held
      // save's thumbnails wait with it. Uploaded on their own, they would
      // reach other devices for a version that is deleted if the next save
      // replaces it, and their objects would keep it from being deleted.
      const held = new Set(this.repeatSaves.heldIds())
      const fresh = this.notActive(stillWanted).filter(
        (e) => !held.has(e.fileId) && !(e.file.thumbForId && held.has(e.file.thumbForId)),
      )
      if (fresh.length > 0) {
        this.app.uploads.registerMany(
          fresh.map((e) => ({ id: e.fileId, size: e.size, kind: e.file.kind })),
        )
        this.polledFiles.push(...fresh)
      } else {
        logger.debug('uploadManager', 'poll_empty', {
          candidates: candidateFiles.length,
          noUri: candidateFiles.length - newEntries.length,
        })
      }

      return this.explicitQueue.length + this.polledFiles.length
    } catch (e) {
      logger.error('uploadManager', 'db_poll_error', { error: e as Error })
      return 0
    }
  }

  /** Signal the loop to stop waiting and check queues immediately. */
  private wake(): void {
    if (this.wakeResolver) {
      this.wakeResolver()
      this.wakeResolver = null
    }
  }

  /**
   * Block until either wake() is called or the timeout elapses.
   * Used by the loop to idle-wait between poll cycles or before flushing.
   */
  private waitForWorkOrTimeout(ms: number, generation: number): Promise<'woken' | 'timeout'> {
    // shutdown() and suspend() call wake(), which does nothing while the loop
    // awaits the database because no wait has set wakeResolver yet. Without
    // this check that loop would sleep a full interval before stopping or
    // parking, and with a batch open it would flush while suspended. A loop a
    // restart replaced would also take the wake-up meant for the new loop.
    if (!this.isCurrent(generation) || this._suspended) return Promise.resolve('woken')
    return new Promise<'woken' | 'timeout'>((resolve) => {
      const timer = setTimeout(() => {
        this.wakeResolver = null
        resolve('timeout')
      }, ms)

      this.wakeResolver = () => {
        clearTimeout(timer)
        resolve('woken')
      }
    })
  }

  /** Update batch state after a successful packer.addPath(). */
  private recordAdd(entry: FileEntry, addMs: number): void {
    this.batch!.lastProcessedAt = Date.now()
    this._packedCount++
    this._packedBytes += entry.size
    this.app.uploads.setStatus(entry.fileId, 'packed')
    const slabsBefore = this.batch!.slabsFilled
    this.batch!.slabsFilled = Math.floor(this.batch!.totalSize / SLAB_SIZE)
    this.batch!.totalAddMs += addMs
    if (this.batch!.slabsFilled > slabsBefore) this.batch!.slabUploadAdds++
  }

  private batchExceedsDuration(): boolean {
    if (!this.batch) return false
    const elapsed = Date.now() - this.batch.startedAt - this.batch.suspendedMs
    return elapsed >= PACKER_MAX_BATCH_DURATION
  }

  /** True when the batch has filled enough slabs to warrant flushing. */
  private shouldFlushDueToLimits(): boolean {
    if (!this.batch) return false
    return this.batch.slabsFilled >= PACKER_MAX_SLABS
  }

  /**
   * True when the current slab is well-filled (>= SLAB_FILL_THRESHOLD) and
   * adding fileSize bytes would cross into a new slab. Flushing at this
   * point preserves the efficient packing of the current slab rather than
   * letting the new file straddle a boundary and waste the remaining space.
   */
  private shouldFlushBeforeAdding(fileSize: number): boolean {
    if (!this.batch) return false

    const currentFill = this.getCurrentSlabFillPercent()
    const currentSlabs = Math.floor(this.batch.totalSize / SLAB_SIZE)
    const newSlabs = Math.floor((this.batch.totalSize + fileSize) / SLAB_SIZE)
    const wouldCrossBoundary = newSlabs > currentSlabs

    return currentFill >= SLAB_FILL_THRESHOLD && wouldCrossBoundary
  }

  /** How full the current (partial) slab is, as a fraction 0-1. */
  private getCurrentSlabFillPercent(): number {
    if (!this.batch) return 0
    return (this.batch.totalSize % SLAB_SIZE) / SLAB_SIZE
  }

  /**
   * Per-shard progress from the SDK. Each callback reports one uploaded
   * shard's size; we accumulate into batch.uploadedShardBytes and divide
   * by the expected encoded size (slabs × (data+parity) shards × SECTOR_SIZE)
   * to produce a batch-level progress fraction, then distribute across
   * files by size weight.
   */
  private onShardUploaded(batch: BatchState, p: ShardProgress): void {
    batch.uploadedShardBytes += Number(p.shardSize)
    this._shardBytes += Number(p.shardSize)
    const elapsedMs = Number(p.elapsedMs)
    // elapsedMs brackets the host RPC with a clock that keeps ticking while
    // the OS freezes the process, so a shard in flight across a suspension
    // reports frozen time as upload time. Skip shards that started before
    // the last resume.
    if (Date.now() - elapsedMs >= this.resumedAt) {
      this.speed.addSample(Number(p.shardSize), elapsedMs)
      this.persistSpeedStats()
    }
    const slabs = Math.ceil(batch.totalSize / SLAB_SIZE)
    const expectedEncoded = slabs * (UPLOAD_DATA_SHARDS + UPLOAD_PARITY_SHARDS) * SECTOR_SIZE
    const batchProgress = expectedEncoded > 0 ? batch.uploadedShardBytes / expectedEncoded : 0

    const batchInfo: BatchInfo = {
      files: batch.files.map((f) => ({
        fileId: f.fileId,
        size: f.size,
      })),
      totalSize: batch.totalSize,
    }

    for (const entry of batch.files) {
      const fileProgress = calculateFileProgress(batchInfo, batchProgress, entry.fileId)
      if (this.progressThrottle) {
        this.progressThrottle(entry.fileId, fileProgress)
      } else {
        this.app.uploads.update(entry.fileId, { progress: fileProgress })
      }
    }
  }

  /**
   * After finalize, pin each object and save it locally. Files deleted
   * during upload are skipped (their upload entry is still cleaned up).
   *
   * Three phases:
   * 1. Parallel pin — up to SAVE_BATCH_CONCURRENCY concurrent pinObject calls
   * 2. Batch DB write — single transaction for all local objects
   * 3. Remove completed uploads
   */
  private async saveBatchObjects(
    batch: BatchState,
    pinnedObjects: PinnedObjectRef[],
  ): Promise<string[]> {
    if (pinnedObjects.length !== batch.files.length) {
      logger.warn('uploadManager', 'object_count_mismatch', {
        objects: pinnedObjects.length,
        files: batch.files.length,
      })
    }

    const sdk = this.internal.requireSdk()
    const indexerURL = await this.app.settings.getIndexerURL()

    type PinResult =
      | {
          type: 'success'
          fileId: string
          size: number
          localObject: LocalObject
        }
      | { type: 'deleted'; fileId: string }
      | { type: 'error'; fileId: string }
      | { type: 'missing'; fileId: string }

    // Phase 1: Parallel pin
    const pool = new SlotPool(SAVE_BATCH_CONCURRENCY)
    const results = await Promise.all(
      batch.files.map((entry, i) =>
        pool.withSlot(async (): Promise<PinResult> => {
          const pinnedObject = pinnedObjects[i]
          if (!pinnedObject) {
            logger.error('uploadManager', 'no_pinned_object', {
              fileId: entry.fileId,
              index: i,
            })
            const message = 'No pinned object returned'
            this.failEntry(entry.fileId, new Error(message), message, 'network')
            return { type: 'missing', fileId: entry.fileId }
          }

          try {
            // A file trashed after its bytes were packed is not pinned. A
            // restore makes it local-only again, and the poll uploads it then.
            const read = await this.app.files.getMetadataForSync(entry.fileId)
            if (!read || read.deletedAt !== null || read.metadata.trashedAt !== null) {
              logger.warn('uploadManager', 'file_deleted_during_upload', {
                fileId: entry.fileId,
                trashed: read?.metadata.trashedAt != null,
              })
              return { type: 'deleted', fileId: entry.fileId }
            }
            const metadata = read.metadata
            // Prefer the SDK's calculated size as the source of truth, in case
            // it differs from the recorded file-system size.
            const sdkSize = Number(pinnedObject.size())
            const size = sdkSize > 0 ? sdkSize : metadata.size
            pinnedObject.updateMetadata(
              encodeFileMetadata(size === metadata.size ? metadata : { ...metadata, size }),
            )
            await retry('pinObject', () => sdk.pinObject(pinnedObject), 3, 1000)

            const appKey = sdk.appKey()
            const localObject = sealPinnedObject(entry.fileId, indexerURL, pinnedObject, appKey)
            logger.debug('uploadManager', 'object_saved', {
              fileId: entry.fileId,
            })
            return {
              type: 'success',
              fileId: entry.fileId,
              size,
              localObject,
            }
          } catch (e) {
            const message = getErrorMessage(e)
            logger.error('uploadManager', 'object_save_error', {
              fileId: entry.fileId,
              error: e as Error,
            })
            this.failEntry(entry.fileId, e, message, 'network')
            return { type: 'error', fileId: entry.fileId }
          }
        }),
      ),
    )

    // Phase 2: Batch DB write.
    const localObjects = results
      .filter((r): r is Extract<PinResult, { type: 'success' }> => r.type === 'success')
      .map((r) => r.localObject)
    // Insert dirty so the next sync-up pass reconciles the uploaded metadata.
    await this.app.localObjects.upsertMany(localObjects, {
      skipInvalidation: true,
      setNeedsSyncUp: true,
    })

    for (const r of results) {
      if (r.type === 'success') {
        this._uploadedCount++
        this._uploadedBytes += r.size
      }
    }

    const successfulFileIds = results
      .filter((r) => r.type !== 'error' && r.type !== 'missing')
      .map((r) => r.fileId)
    for (const id of successfulFileIds) this.retries.delete(id)
    if (successfulFileIds.length > 0) {
      // Persist the SDK size so the local row matches what we uploaded. The upload is not an
      // edit, so the version clock stays put. The object was already flagged when it was
      // inserted, so sync-up pushes the corrected size on the next pass.
      const sizeByFileId = new Map(
        results.flatMap((r) => (r.type === 'success' ? [[r.fileId, r.size] as const] : [])),
      )
      const sizeUpdates = successfulFileIds.flatMap((id) => {
        const size = sizeByFileId.get(id)
        return size === undefined ? [] : [{ id, size }]
      })
      if (sizeUpdates.length > 0) {
        await this.app.files.updateMany(sizeUpdates, {
          updatedAt: 'preserve',
          skipCurrentRecalc: true,
        })
      }
    }

    // Phase 3: Invalidate cache then remove completed uploads.
    // Invalidation must happen before removal so the file record refreshes
    // with the sealed object before the uploading state clears — otherwise
    // the UI briefly shows a "needs upload" icon.
    if (successfulFileIds.length > 0) {
      this.app.caches.library.invalidateAll()
      this.app.caches.libraryVersion.invalidate()
      if (SAVE_REMOVAL_DELAY_MS > 0) {
        await new Promise((resolve) => setTimeout(resolve, SAVE_REMOVAL_DELAY_MS))
      }
      // Only the entries this batch still owns. A file trashed mid-batch and
      // then restored and queued again has a fresh entry, which stays.
      this.app.uploads.removeMany(
        successfulFileIds.filter((id) => this.app.uploads.getEntry(id)?.batchId === batch.batchId),
      )
      // A version now on the indexer needs no cache copy when the mount, the
      // folder a file manager shows, holds it too. A file added there is in
      // both until this point.
      await tidyCopies(this.app, { fileIds: successfulFileIds }).catch((e) => {
        logger.error('uploadManager', 'tidy_failed', { error: e as Error })
      })
    }

    return successfulFileIds
  }
}
