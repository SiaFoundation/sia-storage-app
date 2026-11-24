import type { FileKind } from '../types/files'

/** Lifecycle stage of the sync gate overlay shown during initial catch-up. */
export type SyncGateStatus = 'idle' | 'pending' | 'active' | 'dismissed'

/** Current state of the bi-directional sync engine. */
export type SyncState = {
  /** Whether this device is the active sync leader. */
  isLeader: boolean
  isSyncingDown: boolean
  /** Total number of objects processed during sync-down. */
  syncDownCount: number
  /** Estimated sync-down progress from 0 to 1, based on event timestamps. */
  syncDownProgress: number
  /** Sync-down runs finished since launch, counted whether or not they found events. */
  syncDownRuns: number
  isSyncingUp: boolean
  syncUpProcessed: number
  syncUpTotal: number
  /** Gate overlay status for initial sync catch-up. Session-scoped. */
  syncGateStatus: SyncGateStatus
}

/** Lifecycle stage of a single upload. */
export type UploadStatus = 'queued' | 'packing' | 'packed' | 'uploading' | 'done' | 'error'

/** Tracks the state of a single upload. */
export type UploadEntry = {
  id: string
  name?: string
  /**
   * Record kind: 'file' for a real user file, 'thumb' for a generated
   * thumbnail. Thumbnails are still uploaded, but they're excluded from
   * user-facing file counts (the status line) since counting them inflates
   * the number in a way that confuses users.
   */
  kind?: FileKind
  /** File size in bytes. */
  size: number
  /** Upload progress from 0 to 1. */
  progress: number
  status: UploadStatus
  error?: string
  /** Groups related uploads into a single batch. */
  batchId?: string
  /** Total number of files in this entry's batch. */
  batchFileCount?: number
}

/** Aggregate state of all active and recent uploads. */
export type UploadsState = {
  uploads: Record<string, UploadEntry>
  /**
   * The indexer's last answer on whether the account has no storage left. A
   * check that could not reach the indexer leaves it as it was. While it is
   * set, the uploader takes no new files, and a batch already sending goes on.
   */
  storageFull: boolean
}

/** Upload throughput snapshot, measured over in-flight upload time. */
export type UploadSpeed = {
  /** Bytes/sec of user file data (parity overhead excluded). */
  fileBps: number
  /** Bytes/sec of encoded data on the wire, including parity overhead. */
  rawBps: number
}

/**
 * Who a download is for. `user` is a file someone asked to see or save: a
 * tap, the viewer, a Finder open, `sia download`. It is served first and never
 * dropped. `background` is a prefetch nobody waits on, such as a grid
 * thumbnail. It waits behind every user download, newest first, and only the
 * newest MAX_BACKGROUND_DOWNLOADS_QUEUED stay queued: an older one is dropped,
 * and a thumbnail scrolled back into view asks again.
 */
export type DownloadPriority = 'user' | 'background'

/** Lifecycle stage of a single download. */
export type DownloadStatus = 'queued' | 'downloading' | 'done' | 'error'

/** Tracks the state of a single download. */
export type DownloadEntry = {
  id: string
  status: DownloadStatus
  /** Download progress from 0 to 1. */
  progress: number
  error?: string
}

/** Aggregate state of all active and recent downloads. */
export type DownloadsState = {
  downloads: Record<string, DownloadEntry>
}

/**
 * Why a connect did not leave the app signed in.
 *
 * - `unreachable`: the indexer did not answer, and the daemon keeps trying.
 * - `no-account`: this device holds no app key for the indexer.
 * - `key-refused`: the indexer answered and refused the sign-in, as it does
 *   for a key it no longer accepts and for a request signed by a clock that is off.
 * - `no-client`: the indexer accepted the key and the SDK produced no client.
 */
export type ConnectionProblem = 'unreachable' | 'no-account' | 'key-refused' | 'no-client'

/** State of the app's signed-in client for the indexer. */
export type ConnectionState = {
  /**
   * Whether the app holds a signed-in indexer client. Set when a connect
   * succeeds, and cleared only when a connect fails, on sign-out or on a
   * reset. A dropped network leaves it true on every platform, so a caller
   * that needs to know the indexer answers right now has to ask it.
   */
  isConnected: boolean
  connectionError: string | null
  /**
   * What kind of failure `connectionError` describes, for a client to word
   * and to tell a problem that clears itself from one that needs the user.
   * Only the daemon sets it, so on mobile it stays null beside its own text.
   */
  connectionProblem: ConnectionProblem | null
  /** Whether an authentication handshake is in progress. */
  isAuthing: boolean
  isReconnecting: boolean
}

/** A single step in the app initialization sequence. */
export type InitStep = {
  id: string
  /** Human-readable name shown in the UI. */
  label: string
  /** Detailed status or error message for this step. */
  message: string
  /** Epoch timestamp (ms) when this step began. */
  startedAt: number
}

/** Overall app initialization progress and status. */
export type InitState = {
  steps: Record<string, InitStep>
  isInitializing: boolean
  initializationError: string | null
}
