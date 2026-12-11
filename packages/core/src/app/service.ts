import type { CacheEvictionResult, ClearState } from '../services/cacheEviction'
import type { TransferMemoryBudget } from '../services/transferMemoryBudget'
import type { Account, Host, ObjectsCursor, SdkAdapter } from '../adapters/sdk'
import type { DehydrateResult, Mount, MountChanges, ResendResult } from '../adapters/mount'
import type { ThumbnailResult } from '../adapters/thumbnail'
import type {
  ProviderBatchApplied,
  Directory,
  AppendToOpenImportResult,
  DirectoryWithCount,
  FileQueryOpts,
  EvictionCursor,
  EvictionRow,
  FinalizeResult,
  FsMetaRow,
  ImportFileRow,
  ImportRow,
  ImportSource,
  ImportSummary,
  MountCandidate,
  MountCopy,
  MountCursor,
  SecondCopy,
  LibraryQueryParams,
  SyncUpObjectRow,
  Tag,
  TagWithCount,
  UploadStats,
} from '../db/operations'
import type { LocalObject, LocalObjectRef } from '../encoding/localObject'
import type { ContentHash } from '../lib/contentHash'
import type { TransferSpeedSnapshot } from '../lib/transferSpeed'
import type { ChangeSource } from './events'
import type {
  ProviderBatch,
  ProviderBatchOutcome,
  ProviderChanges,
  ProviderFetchResult,
  ProviderRangeResult,
  ProviderThumbnail,
  ProviderItem,
  ProviderItemKind,
  ProviderWriteResult,
  ProviderPage,
  ProviderProgress,
  MountCursorState,
} from '../types/provider'
import type { ShareFile, ShareLink, ShareLinkMode } from '../types/shareLinks'
import type { AdoptFileHashed, AdoptFilePlain, ImportCopyResult } from '../services/fsFileUri'
import type {
  FileKind,
  FileMetadata,
  FileRecord,
  FileRecordRow,
  FileUpdate,
  ThumbSize,
  ThumbnailImage,
  RecentFile,
  RestoredFile,
  TrashEntry,
  UpdatedAtWrite,
} from '../types/files'
import type {
  ConnectionState,
  DownloadEntry,
  DownloadPriority,
  DownloadsState,
  InitState,
  InitStep,
  SyncState,
  UploadEntry,
  UploadSpeed,
  UploadStatus,
  UploadsState,
} from './stores'

/** SWR cache helpers for a single cache namespace, parameterized by optional key parts. */
export type SwrCacheBy<T = unknown> = {
  /** Builds the SWR key array for the given key parts. */
  key: (...parts: string[]) => string[]
  /** Invalidates the cached entry matching the given key parts. */
  invalidate: (...parts: string[]) => Promise<any>
  /** Invalidates all entries in this cache namespace. */
  invalidateAll: () => Promise<any>
  /** Directly sets the cached data for the given key parts. */
  set: (data: T, ...parts: string[]) => Promise<any>
  /** Returns coalesced invalidate/invalidateAll: at once when quiet, once per `ms` under a stream. */
  coalesced: (ms: number) => {
    invalidate: (...parts: string[]) => void
    invalidateAll: () => void
    flush: (...parts: string[]) => void
  }
}

/** A SwrCacheBy that a list query fills without undoing a newer write. See `swrFillableCacheBy`. */
export type SwrFillableCacheBy<T = unknown> = Omit<SwrCacheBy<T>, 'coalesced'> & {
  /** Taken before a query whose answer is passed to `fill`. */
  mark: () => number
  /** Sets the entry unless it, or the whole cache, was written or invalidated after `mark` returned `since`. */
  fill: (since: number, data: T, ...parts: string[]) => void
}

/** Cache that tracks library data version changes via a monotonic counter. */
export interface LibraryVersionCache {
  /** Bumps the version number, signaling that library data has changed. */
  invalidate(): void
  /** Subscribes to version changes; returns an unsubscribe function. */
  subscribe(listener: () => void): () => void
  /** Returns the current version number. */
  getVersion(): number
}

/** All SWR caches used by the app, keyed by domain. */
export interface AppCaches {
  /** Filled by useFileList with each row's favorite flag, read by useIsFavorite. */
  tags: SwrFillableCacheBy
  directories: SwrCacheBy
  library: SwrCacheBy
  /** Imports list + per-import summary. Every import_files write invalidates it
   * through a 1s coalescer, so a large drain refreshes consumers once a second. */
  imports: SwrCacheBy
  fileById: SwrCacheBy
  thumbnails: {
    best: SwrCacheBy
    byFileId: SwrCacheBy
  }
  /** Per-fileId local URI (`file://…` when on disk, null when not).
   *  Filled by useFileList from the LEFT JOIN flag so list-row
   *  useFsFileUri hooks short-circuit. */
  fsFileUri: SwrFillableCacheBy<string | null>
  libraryVersion: LibraryVersionCache
  settings: SwrCacheBy
  sync: SwrCacheBy
  uploads: SwrCacheBy
  downloads: SwrCacheBy
  connection: SwrCacheBy
  init: SwrCacheBy
  sdk: SwrCacheBy
  hosts: SwrCacheBy
  shareLinks: SwrCacheBy
}

/** Primary API contract for all platform apps. All state and mutations flow through this facade. */
export interface AppService {
  /**
   * Runs PRAGMA optimize to refresh query planner stats. WAL trimming is
   * handled by SQLite's own wal_autocheckpoint (configured at DB open),
   * which fires inside the writer's commit path — safer than a manual
   * checkpoint statement, which on expo-sqlite can surface SQLITE_LOCKED
   * through finalizeAsync under concurrent reader load.
   */
  optimize(): Promise<void>
  /** Tag operations: create, query, and manage file tags. */
  tags: {
    /** Returns all tags with their associated file counts. */
    getAll(): Promise<TagWithCount[]>
    /** Returns all tags assigned to a file. */
    getForFile(fileId: string): Promise<Tag[]>
    /** Returns tag names for a file, or undefined if the file has no tags. */
    getNamesForFile(fileId: string): Promise<string[] | undefined>
    /** Searches tags by name prefix. */
    search(query: string, limit?: number): Promise<Tag[]>
    /** Returns whether a file is tagged as a favorite. */
    isFavorite(fileId: string): Promise<boolean>
    /** Adds a tag (by name) to a file, creating the tag if needed. */
    add(fileId: string, tagName: string): Promise<void>
    /** Adds a tag (by name) to multiple files. */
    addToFiles(fileIds: string[], tagName: string): Promise<void>
    /** Removes a tag assignment from a file. */
    remove(fileId: string, tagId: string): Promise<void>
    /** Toggles the favorite tag on a file. */
    toggleFavorite(fileId: string): Promise<void>
    /** Renames an existing tag. */
    rename(tagId: string, name: string): Promise<void>
    /** Deletes a tag and all its file assignments. */
    delete(tagId: string): Promise<void>
    /** Creates a new tag with the given name. */
    create(name: string): Promise<Tag>
    /** Returns an existing tag by name, or creates one if it does not exist. */
    getOrCreate(name: string): Promise<Tag>
    /** Ensures built-in system tags (e.g., favorites) exist. */
    ensureSystemTags(): Promise<void>
    /** Reconciles a file's tags with the given metadata tag names. */
    syncFromMetadata(
      fileId: string,
      tagNames: string[] | undefined,
      opts?: { skipInvalidation?: boolean },
    ): Promise<void>
    /** Batch reconciles tags from metadata for multiple files. */
    syncManyFromMetadata(
      entries: { fileId: string; tagNames: string[] }[],
      opts?: { skipInvalidation?: boolean },
    ): Promise<void>
  }
  /** File CRUD, queries, trash, and purge operations. */
  files: {
    /** Returns a file by ID. */
    getById(id: string): Promise<FileRecord | null>
    /** Returns files by IDs. */
    getByIds(ids: string[]): Promise<FileRecord[]>
    /** Returns a file by object ID and indexer URL. */
    getByObjectId(objectId: string, indexerURL: string): Promise<FileRecord | null>
    /**
     * Returns the current version of every file matching one of `names`
     * in `directoryId`. Used by the manual import path to count name
     * collisions and surface an "Added N files as new versions" toast.
     */
    getCurrentByNamesInDirectory(names: string[], directoryId: string | null): Promise<FileRecord[]>
    /**
     * Live files stored as TIFF whose name gives a raw format built on TIFF,
     * such as a .dng, each with that raw type.
     */
    getRawPhotosStoredAsTiff(): Promise<{ id: string; type: string }[]>
    /** Returns a file by name (current version). */
    getByName(name: string): Promise<FileRecord | null>
    /** Returns a file by name among unfiled files (no directory). */
    getByNameInUnfiled(name: string): Promise<FileRecord | null>
    /** Returns a file by name within a directory path. */
    getByNameInDirectoryPath(name: string, directoryPath: string): Promise<FileRecord | null>
    /** Returns a file by content hash. */
    getByContentHash(hash: ContentHash): Promise<FileRecord | null>
    /** Returns files by content hashes. */
    getByContentHashes(hashes: ContentHash[]): Promise<FileRecord[]>
    /** Queries files with filtering, sorting, and pagination. */
    query(opts: FileQueryOpts): Promise<FileRecord[]>
    /** Returns the count of files matching the query. */
    queryCount(opts: FileQueryOpts): Promise<number>
    /** Returns count and total size for files matching the query. */
    queryStats(opts: FileQueryOpts): Promise<{ count: number; totalBytes: number }>
    /** Queries file rows for library display. Each row includes
     *  isFavorite and fsExists flags (0|1) computed via LEFT JOINs so
     *  list-row hooks short-circuit instead of issuing one SELECT
     *  per visible row. */
    queryLibrary(
      opts: LibraryQueryParams & { limit?: number; offset?: number },
    ): Promise<Array<FileRecordRow & { isFavorite: number; fsExists: number }>>
    /** Creates a file, optionally with a local object. */
    create(
      record: Omit<FileRecord, 'objects'>,
      localObject?: LocalObject,
      opts?: {
        skipInvalidation?: boolean
        skipCurrentRecalc?: boolean
        /**
         * Files the row at insert. Creating at root and moving after would
         * journal a departure from root that no reader ever saw.
         */
        directoryId?: string | null
      },
    ): Promise<void>
    /** Creates multiple files. Optionally places them all in a directory in the same insert. */
    createMany(
      records: Omit<FileRecord, 'objects'>[],
      opts?: {
        conflictClause?: 'OR IGNORE'
        skipCurrentRecalc?: boolean
        directoryId?: string | null
      },
    ): Promise<void>
    /** Upserts multiple files. One that arrives in the trash leaves every share link. */
    upsertMany(
      records: Omit<FileRecord, 'objects'>[],
      opts?: { skipCurrentRecalc?: boolean; directoryIdByFileId?: Map<string, string> },
    ): Promise<void>
    /** Returns full metadata for a file, including tags and directory. */
    getMetadata(id: string): Promise<FileMetadata | null>
    /**
     * Returns the push metadata plus the row's deletedAt in a single read, so
     * sync-up can detect a tombstone that landed mid-round-trip without a
     * second readFile.
     */
    getMetadataForSync(
      id: string,
    ): Promise<{ metadata: FileMetadata; deletedAt: number | null } | null>
    /** Returns file rows by IDs (no objects join). */
    getRowsByIds(ids: string[]): Promise<Map<string, FileRecordRow>>
    /** Returns file rows by object IDs and indexer URL (no objects join). */
    getRowsByObjectIds(objectIds: string[], indexerURL: string): Promise<Map<string, FileRecordRow>>
    /** Returns distinct directory IDs for the given file IDs. */
    getDirectoryIdsForFiles(fileIds: string[]): Promise<string[]>
    /**
     * Tombstones files (sets deletedAt and trashedAt). `setNeedsSyncUp` defaults
     * to true so the file's objects are flagged and sync-up deletes them remotely;
     * sync-down passes false because the delete is already remote-originated.
     */
    tombstone(
      fileIds: string[],
      opts?: { skipInvalidation?: boolean; setNeedsSyncUp?: boolean },
    ): Promise<void>
    /** Updates a file. */
    update(
      update: FileUpdate,
      opts: {
        updatedAt: UpdatedAtWrite
        skipInvalidation?: boolean
        skipCurrentRecalc?: boolean
      },
    ): Promise<void>
    /** Updates multiple files. */
    updateMany(
      updates: FileUpdate[],
      opts: {
        updatedAt: UpdatedAtWrite
        skipCurrentRecalc?: boolean
      },
    ): Promise<void>
    /** Updates a file and upserts its local object. */
    updateWithLocalObject(
      update: FileUpdate,
      localObject: LocalObject,
      opts: { updatedAt: UpdatedAtWrite; skipInvalidation?: boolean },
    ): Promise<void>
    /** Hard-deletes a file by ID. */
    delete(id: string, opts?: { skipInvalidation?: boolean }): Promise<void>
    /** Hard-deletes multiple files by ID. */
    deleteMany(ids: string[]): Promise<void>
    /** Hard-deletes all files. */
    deleteAll(): Promise<void>
    /** Hard-deletes a file and its thumbnails. */
    deleteWithThumbnails(id: string): Promise<void>
    /** Hard-deletes multiple files and their thumbnails. */
    deleteManyWithThumbnails(ids: string[]): Promise<void>
    /** Hard-deletes lost files and their thumbnails. */
    deleteLost(indexerURL: string): Promise<number>
    /** Recalculates the current version flag for version groups containing the given file IDs. */
    recalculateCurrent(fileIds: string[]): Promise<void>
    /** Recalculates the current version flag for the given version groups. */
    recalculateCurrentForGroups(
      groups: { name: string; directoryId: string | null }[],
    ): Promise<void>
    /** The DISTINCT (name, directoryId) version groups the given file IDs sit in. */
    queryNameDirGroups(fileIds: string[]): Promise<{ name: string; directoryId: string | null }[]>
    /**
     * For files sync just created or updated, records when the device that
     * added each one uploaded it, from its earliest object. Call it after
     * their objects are written.
     */
    recordAddedElsewhere(fileIds: string[]): Promise<void>
    /**
     * Gives each live file in `fileIds` whose newest version is older than a
     * recorded move or delete made on this device that change, as sync-down
     * does for files arriving from other devices
     * (`ops.applyPathChangesToArrivals`). Answers the version stacks and
     * folders it changed, for the caller to recalculate and clean up.
     */
    applyPathChanges(fileIds: string[]): Promise<{
      groups: { name: string; directoryId: string | null }[]
      directoryIds: string[]
    }>
    /**
     * Records as restored each folder delete here that took one of
     * `arriving` into the trash, as a restore here does, for sync-down to
     * call before it writes another device's later live versions of those
     * files. Only a version in the folder its file was trashed from, under
     * the name a restore gives it, counts as a restore
     * (`ops.recordFolderRestoresOfTrashed`).
     */
    recordFolderRestoresOfTrashed(
      arriving: { id: string; name: string; directory: string; updatedAt: number }[],
    ): Promise<void>
    /**
     * Records, for each folder delete here that took one of `arriving` into
     * the trash, and each delete of one of them a shell's batch made by
     * itself, the trash entry another device's later trashed version puts
     * that file in, for sync-down to call before it writes those versions
     * (`ops.recordFolderDeletesRetrashed`).
     */
    recordFolderDeletesRetrashed(
      arriving: { id: string; trashedFolder: string | null; trashedAt: number }[],
    ): Promise<void>
    /** Trashes files and their thumbnails. */
    trash(ids: string[]): Promise<void>
    /** Restores files and their thumbnails from trash. */
    restore(ids: string[]): Promise<void>
    /**
     * Deletes `file` with its thumbnails and local copies, as
     * `tombstoneWithThumbnailsAndCleanup` does, only when it is an older
     * version made on this device that has no object on any indexer, a local
     * copy, and no share link naming it. The check and the delete run in one
     * transaction. Returns whether it deleted the file. The caller withdraws
     * the file from the uploader first.
     */
    deleteIfUnsentOlderVersion(file: { id: string; type: string }): Promise<boolean>
    /** Returns the count of unuploaded files. */
    getUnuploadedCount(): Promise<number>
    /** Returns the total unuploaded bytes (the pending-local bytes the paced-throttle backlog gate reads). */
    getUnuploadedBytes(): Promise<number>
    /** Returns unuploaded files. */
    getUnuploaded(): Promise<{ id: string; name: string; type: string; size: number }[]>
    /** Returns summaries of all active files. */
    getActiveSummaries(): Promise<{ id: string; kind: string; type: string; size: number }[]>
    /** Returns IDs of files uploaded to the given indexer. */
    getUploadedIds(indexerUrl: string): Promise<string[]>
    /** Tombstones files past the trash retention period. */
    autoPurge(): Promise<number>
    /** Tombstones files and thumbnails (sets deletedAt). */
    tombstoneWithThumbnails(ids: string[]): Promise<void>
    /** Tombstones files and thumbnails, then cleans up local files and uploads. */
    tombstoneWithThumbnailsAndCleanup(files: { id: string; type: string }[]): Promise<void>
    /** Tombstones files past trash retention, then cleans up local files and uploads. */
    autoPurgeWithCleanup(): Promise<void>
    /**
     * Moves to the trash each older version uploaded to `indexerURL` and
     * replaced at least a day ago. Returns how many it moved. It keeps a
     * version a share link names only by this device's link rows, so the
     * background pass calls it through `shares.syncLinksAndTrashOlderVersions`,
     * which lists the links first and holds off link changes while it runs.
     */
    trashOlderVersions(indexerURL: string): Promise<number>
    /** Files in the trash, one entry per file with the versions trashed with it, most recently trashed first. */
    trashEntries(opts?: { limit?: number; offset?: number }): Promise<TrashEntry[]>
    /** How many entries the trash holds. */
    trashCount(): Promise<number>
    /**
     * The `limit` files added to the library most recently, on any device,
     * newest first, with uploaded meaning an object on `indexerURL`.
     */
    recent(indexerURL: string, limit: number): Promise<RecentFile[]>
    /**
     * Takes these entries out of the trash with every version they hold.
     * One whose name a live file has taken since comes back renamed, as
     * `photo (restored).jpg`. Entries no longer in the trash are skipped.
     */
    restoreTrashEntries(entryIds: string[]): Promise<RestoredFile[]>
    /**
     * Takes the trashed version of the file with stack id `stackId` and
     * content hash `hash` out of the trash, with the file's other versions
     * trashed with it, unless the file has a live version. Files trashed with
     * it in a folder delete stay in the trash. Answers whether it did.
     */
    restoreTrashedVersion(stackId: string, hash: string): Promise<boolean>
    /**
     * Deletes these entries for good, every version they hold, and returns
     * the ids of those deleted. One restored or deleted elsewhere since the
     * caller read it is skipped.
     */
    deleteTrashEntries(entryIds: string[]): Promise<string[]>
    /** Deletes everything in the trash for good and returns how many entries it held. */
    emptyTrash(): Promise<number>
    /** Returns the count of lost files for an indexer. */
    getLostCount(indexerURL: string): Promise<number>
    /** Returns count and total size of lost files for an indexer. */
    getLostStats(indexerURL: string): Promise<{ count: number; totalBytes: number }>
    /** Returns lost files for an indexer. */
    getLost(indexerURL: string): Promise<FileRecordRow[]>
    /** Returns all versions of a file, ordered by updatedAt DESC. */
    getVersionHistory(name: string, directoryId: string | null): Promise<FileRecord[]>
    /** The stamp for bytes a storage-provider shell saved at `at` while it was not running, edited from the version `baseId`, among the versions at this name. Moves up the versions that belong above them (`ops.stampShellSave`). */
    stampShellSave(
      name: string,
      directoryId: string | null,
      save: { at: number; baseId?: string },
    ): Promise<number>
    /**
     * Adds bytes already in managed storage under `version.id` as the newest
     * version of the file `replacesId` belongs to, with its tags and a local
     * copy record. 'missing' when `replacesId` names no live file, and
     * 'unchanged' when the file's newest version already holds these bytes.
     * 'stale' when the bytes are `version.base`, the version the writer
     * started from, and the newest version is another, so nothing is added.
     */
    addVersion(
      replacesId: string,
      version: { id: string; size: number; hash: ContentHash; base?: string },
    ): Promise<'added' | 'unchanged' | 'stale' | 'missing'>
    /** Renames all versions of a file. */
    renameFile(id: string, newName: string): Promise<void>
    /**
     * Applies a storage-provider shell's batch of changes made while it was
     * not running (`ops.applyProviderBatch`). `provider.applyBatch` calls
     * this and then settles the mount's copies, and is the call a shell makes.
     */
    applyProviderBatch(batch: ProviderBatch): Promise<ProviderBatchApplied>
    /** Moves all versions of a file to a directory. */
    moveFile(id: string, dirId: string | null): Promise<void>
    /** Moves all versions of every given file to a directory (null to unfile). */
    moveFiles(fileIds: string[], dirId: string | null): Promise<void>
    /**
     * Trashes all versions of a file by ID. The folder it leaves is deleted when
     * nothing is left in it, unless `keepFolder` is set.
     */
    trashFile(id: string, opts?: { keepFolder?: boolean }): Promise<void>
    /** Tombstones all versions of a file by ID. */
    tombstoneFile(id: string): Promise<void>
    /** Trashes all versions of a file by name and directory. */
    trashAllVersions(name: string, directoryId: string | null): Promise<string[]>
  }
  /** Directory operations: create, rename, delete, move, and organize files into directories. */
  directories: {
    /** Returns all directories with their file and subdirectory counts. */
    getAll(): Promise<DirectoryWithCount[]>
    /** Returns the number of directories; unlike getAll it builds no per-folder file counts. */
    count(): Promise<number>
    /** Returns a directory by ID. */
    getById(id: string): Promise<Directory | null>
    /** Returns a directory by exact path match. */
    getByPath(path: string): Promise<Directory | null>
    /** Returns the directory path for a file, or undefined if unfiled. */
    getPathForFile(fileId: string): Promise<string | undefined>
    /** Returns the directory path of each of these files that is in one, keyed by file id. */
    getPathsForFiles(fileIds: string[]): Promise<Record<string, string>>
    /** Returns direct children of a directory (null for root). */
    getChildren(parentPath: string | null): Promise<DirectoryWithCount[]>
    /** Creates a new directory, optionally under a parent path. */
    create(name: string, parentPath?: string): Promise<Directory>
    /** Returns an existing directory by name, or creates one if it does not exist. */
    getOrCreate(name: string, parentPath?: string): Promise<Directory>
    /** Creates all intermediate directories for a path and returns the leaf. */
    getOrCreateAtPath(path: string): Promise<Directory>
    /** Deletes a directory and all descendants, and throws if any of them holds a file. */
    delete(id: string): Promise<void>
    /** Deletes a directory and all descendants, trashes their files, and takes those files off every share link. */
    deleteAndTrashFiles(id: string, opts?: { keepParent?: boolean }): Promise<number>
    /** Deletes directories that have no active files or subdirectories. Walks up the tree. */
    deleteEmpty(directoryIds: string[], opts?: { skipInvalidation?: boolean }): Promise<number>
    /** Renames a directory and updates all descendant paths. Returns the updated directory. */
    rename(id: string, name: string): Promise<Directory>
    /** Moves a directory under a new parent (null for root). */
    moveDirectory(directoryId: string, newParentPath: string | null): Promise<void>
    /**
     * Files a single brand-new record into a directory (one version, e.g. fresh
     * import/ingest). For moving an existing file use files.moveFile, which moves
     * the whole version stack — this single-row move would split a version history.
     */
    moveFile(fileId: string, dirId: string | null): Promise<void>
    /** Returns how many of the given files belong to a directory. */
    countFilesWithDirectories(fileIds: string[]): Promise<number>
    /** Reconciles a file's directory assignment with metadata. */
    syncFromMetadata(
      fileId: string,
      dirPath: string | undefined,
      opts?: { skipInvalidation?: boolean; skipCurrentRecalc?: boolean },
    ): Promise<void>
    /**
     * Creates every missing directory in the given paths, stored in NFC, and
     * returns a map from each path exactly as passed in to its row id.
     */
    ensureAtPaths(
      paths: Iterable<string>,
      opts?: { skipInvalidation?: boolean },
    ): Promise<Map<string, string>>
    /**
     * Batch reconciles directory assignments from metadata. A live file goes into
     * `directoryPath`, which is created. A trashed file (`trash` set) goes into no
     * folder and remembers `trash.from` as the one it restores to. When that is
     * undefined it keeps the folder it already remembers, else its current one. Returns old version groups for
     * recalculation.
     */
    syncManyFromMetadata(
      entries: {
        fileId: string
        directoryPath: string
        trash?: { from: string | undefined; folder: string | null }
      }[],
      opts?: { skipInvalidation?: boolean },
    ): Promise<{ name: string; directoryId: string | null }[]>
  }
  /** Thumbnail queries and generation. */
  thumbnails: {
    /**
     * MIME types the configured thumbnail adapter can decode. Used by the
     * scanner to filter candidates at the SQL level so unsupported types
     * don't get re-scanned on every cold start.
     */
    readonly allowedTypes: readonly string[]
    /** Returns all thumbnail records for a file. */
    getForFile(fileId: string): Promise<FileRecord[]>
    /** Returns the best available thumbnail at or above the required size. */
    getBest(fileId: string, requiredSize: ThumbSize): Promise<FileRecord | null>
    /** Returns a thumbnail for a specific file and size combination. */
    getByFileIdAndSize(fileId: string, size: ThumbSize): Promise<FileRecord | null>
    /** Returns thumbnail info (id, type) for multiple files. */
    getInfoForFiles(fileIds: string[]): Promise<{ id: string; type: string }[]>
    /** Returns all available thumbnail sizes for a file. */
    getSizesForFile(fileId: string): Promise<ThumbSize[]>
    /** Returns a map of fileId → available thumbnail sizes for a batch of files. */
    getSizesForFiles(fileIds: string[]): Promise<Map<string, ThumbSize[]>>
    /**
     * Records a thumbnail for the file its `thumbForId` names, only while
     * that file is neither trashed nor deleted. Returns whether it recorded
     * one. Its bytes are the caller's to remove when it did not.
     */
    createForLiveFile(
      record: Omit<FileRecord, 'objects'> & { thumbForId: string },
    ): Promise<boolean>
    /** Returns whether a thumbnail exists for a given file and size. */
    existsForFileAndSize(fileId: string, size: ThumbSize): Promise<boolean>
    /**
     * One version's thumbnail at `size` as base64 image data, for a window
     * that cannot read files from disk. Downloaded first at user priority if
     * only another device has it. Null when no thumbnail of that size has
     * synced, or the file is trashed or deleted. Throws when the download fails.
     */
    read(fileId: string, size: ThumbSize): Promise<ThumbnailImage | null>
    /** Returns a page of candidate originals that still need thumbnails generated. */
    queryCandidatePage(
      pageSize: number,
      cursor: { createdAt: number; id: string } | undefined,
      allowedTypes: readonly string[],
    ): Promise<
      {
        id: string
        hash: string
        type: string
        mediaAssetId: string | null
        createdAt: number
      }[]
    >
    /** Returns overall thumbnail scan progress (count of originals and thumbs). */
    queryProgress(allowedTypes: readonly string[]): Promise<{ originals: number; thumbs: number }>
    /** Generates a single image thumbnail at the given size. */
    generate(sourcePath: string, targetSize: number): Promise<ThumbnailResult>
    /** Generates image thumbnails at multiple sizes in one pass. */
    generateBatch(sourcePath: string, sizes: number[]): Promise<Map<number, ThumbnailResult>>
    /** Generates a video thumbnail at the given size. */
    generateVideo(sourcePath: string, targetSize: number): Promise<ThumbnailResult>
  }
  /** Local object (remote reference) CRUD for file-to-indexer mappings. */
  localObjects: {
    /** Returns lightweight object refs for a file. */
    getRefsForFile(fileId: string): Promise<LocalObjectRef[]>
    /** Returns lightweight object refs for multiple files. */
    getRefsForFiles(fileIds: string[]): Promise<Record<string, LocalObjectRef[]>>
    /** Returns full local objects for a file. */
    getForFile(fileId: string): Promise<LocalObject[]>
    /** Creates or updates a local object. */
    upsert(object: LocalObject, opts?: { skipInvalidation?: boolean }): Promise<void>
    /** Deletes a local object by object ID and indexer URL. */
    delete(
      objectId: string,
      indexerURL: string,
      opts?: { skipInvalidation?: boolean },
    ): Promise<void>
    /** Deletes all local objects for a file. */
    deleteForFile(fileId: string, opts?: { skipInvalidation?: boolean }): Promise<void>
    /** Deletes all local objects for multiple files. */
    deleteManyForFiles(fileIds: string[]): Promise<void>
    /**
     * Creates or updates multiple local objects. `setNeedsSyncUp` controls the
     * dirty flag: upload passes true; sync-down omits it to preserve a pending
     * flag while refreshing the object metadata.
     */
    upsertMany(
      objects: LocalObject[],
      opts?: { skipInvalidation?: boolean; setNeedsSyncUp?: boolean },
    ): Promise<void>
    /** Returns the count of local objects for a file. */
    countForFile(fileId: string): Promise<number>
    /** Returns the count of local objects for a file on one indexer. */
    countForFileOnIndexer(fileId: string, indexerURL: string): Promise<number>
    /** Deletes local objects by object IDs for a given indexer. */
    deleteManyByObjectIds(
      objectIds: string[],
      indexerURL: string,
      opts?: { skipInvalidation?: boolean },
    ): Promise<void>
    /** Returns file IDs that have no remaining objects. */
    queryFilesWithNoObjects(fileIds: string[]): Promise<string[]>
    /** Dirty objects pinned to an indexer — the sync-up work list (one per object). */
    getSyncUpBatch(indexerURL: string, limit: number): Promise<SyncUpObjectRow[]>
    /** Count of dirty objects pinned to an indexer (sync-up progress total). */
    countSyncUp(indexerURL: string): Promise<number>
    /**
     * Compare-and-swap clear: clears an object's flag only if the file's edit
     * clock is unchanged since `expectedFileUpdatedAt`, so an edit landing
     * mid-round-trip stays flagged for the next pass.
     */
    clearIfUnchanged(
      objectId: string,
      indexerURL: string,
      expectedFileUpdatedAt: number,
    ): Promise<void>
    /** Clears the flag on the given objects (sync-down remote-newer winners). */
    clearMany(indexerURL: string, objectIds: string[]): Promise<void>
    /** Flags every object dirty (the advanced "resync metadata" escape hatch). */
    markAllNeedsSyncUp(): Promise<void>
  }
  /** Local file system operations: metadata tracking, caching, and file I/O. */
  fs: {
    /** Reads the file system metadata row for a file. */
    readMeta(fileId: string): Promise<FsMetaRow | null>
    /** Creates or updates file system metadata for a file. */
    upsertMeta(row: FsMetaRow): Promise<void>
    /** Deletes file system metadata for a file. */
    deleteMeta(fileId: string): Promise<void>
    /** Deletes file system metadata for multiple files. */
    deleteMetaBatch(fileIds: string[]): Promise<void>
    /** Updates the last-used timestamp for a file. */
    updateMetaUsedAt(fileId: string, usedAt?: number): Promise<void>
    /** Returns the total size in bytes of all tracked local files. */
    calcTotalSize(): Promise<number>
    /**
     * Bytes of the local file copies eviction keeps because none has a backup
     * it accepts: no object on `indexerURL` for a current or trashed file, and
     * none on any indexer for a superseded version.
     */
    calcNotBackedUpSize(indexerURL: string): Promise<number>
    /**
     * Returns files eligible for eviction after `after`, ordered by least
     * recently used. With `thumbnails`, a file of one of `types` waits for its
     * thumbnails until its copy was added before `addedBefore`.
     */
    evictionCandidates(
      indexerURL: string,
      thresholdUsedAt: number,
      after: EvictionCursor | null,
      limit: number,
      thumbnails?: { types: readonly string[]; addedBefore: number },
    ): Promise<EvictionRow[]>
    /** Returns cached superseded file versions (current=0) uploaded to any indexer, after `after`. */
    nonCurrentCachedFiles(
      thresholdUsedAt: number,
      after: EvictionCursor | null,
      limit: number,
    ): Promise<EvictionRow[]>
    /** Returns cached trashed files (and their thumbs) uploaded to `indexerURL`, after `after`. No age gate. */
    trashedCachedFiles(
      indexerURL: string,
      after: EvictionCursor | null,
      limit: number,
    ): Promise<EvictionRow[]>
    /**
     * Returns the subset of fileIds that are orphaned (no fs row or soft-deleted),
     * sparing any whose fs row was added at or after `writtenSince`.
     */
    findOrphanedFileIds(fileIds: string[], opts?: { writtenSince?: number }): Promise<Set<string>>
    /** Stored type of each live file among `fileIds`; absent when tombstoned or gone. */
    liveFileTypes(fileIds: string[]): Promise<Map<string, string>>
    /** Which of `fileIds` still have an in-flight import_files row (owns bytes on disk). */
    inFlightImportFileIds(fileIds: string[]): Promise<Set<string>>
    /**
     * Returns the local file URI if the file exists on disk, or null. Counts as
     * a use for cache eviction only with `recordUse: true`, which reads the
     * user asks for pass, such as opening or sharing a file.
     */
    getFileUri(
      file: { id: string; type: string },
      opts?: { recordUse?: boolean },
    ): Promise<string | null>
    /** Returns the predicted local file URI for an id+type pair, with
     *  no disk check or side effects. Callers that already know the file
     *  is on disk (e.g., the library fetcher priming the fs URI cache)
     *  use this to avoid the stat round trip getFileUri performs. */
    uri(file: { id: string; type: string }): string
    /** Byte size at `type`'s path, or null when nothing is there. Throws when
     *  the stat itself fails. A plain stat: unlike getFileUri it never drops
     *  the fs row, so probing for bytes can't destroy the row recording them. */
    sizeOnDisk(file: { id: string; type: string }): Promise<number | null>
    /**
     * Removes a local file from disk and its fs row. With `skipIfLocked`, leaves
     * a file being downloaded or exported alone and resolves false.
     */
    removeFile(
      file: { id: string; type: string },
      opts?: { skipIfLocked?: boolean },
    ): Promise<boolean>
    /**
     * Removes a local file by its literal path (orphan-scanner temp sweep) and
     * returns the bytes removed, 0 when nothing was there.
     */
    removeFileByPath(path: string): Promise<number>
    /** Copies a file from the source URI into managed storage; returns the
     * stored uri and size. */
    copyFile(
      file: { id: string; type: string },
      sourceUri: string,
      opts?: { usedAt?: number },
    ): Promise<{ uri: string; size: number }>
    /**
     * The import scanner's claim-scoped copy; same bookkeeping as copyFile.
     * Returns ImportCopyResult: the `stream`/`asset` arms carry the hash and
     * classification input from the copy's single read; the `plain` arm means
     * the caller hashes and classifies from the local file.
     * `signal`/`onProgress` are in-process-only and dropped over IPC; an IPC
     * transport must base64 `headerBytes`.
     */
    importCopy(
      file: { id: string; type: string },
      sourceUri: string,
      opts: {
        usedAt?: number
        claimToken: string
        signal?: AbortSignal
        onProgress?: (bytesCopied: number, totalBytes: number | null) => void
        /** Consume the source (staged temps only; every other kind is read-only). */
        move?: boolean
      },
    ): Promise<ImportCopyResult>
    /** Writes file data to managed storage, computes hash, and upserts metadata. */
    writeFileData(
      file: { id: string; type: string },
      data: ArrayBuffer,
    ): Promise<{ uri: string; size: number; hash: ContentHash | '' }>
    /** Takes ownership of a source file by moving it into managed storage and
     * upserts metadata. Hashes by default (returns the `sha256:<hex>` string);
     * the download path passes `hash: false` to skip the extra read (size
     * only), since it already knows the size and never reads the hash back. */
    adoptFile(file: { id: string; type: string }, sourceUri: string): Promise<AdoptFileHashed>
    adoptFile(
      file: { id: string; type: string },
      sourceUri: string,
      opts: { hash: false },
    ): Promise<AdoptFilePlain>
    /** Renames the on-disk path to match a new mime type. Call before persisting `type`. */
    renameToType(file: { id: string; type: string }, newType: string): Promise<{ uri: string }>
    /**
     * Detects the MIME type of the file at `path` from its bytes, then from the
     * extension of `name`. With no `name`, the Node adapter falls back to the
     * path's extension and the mobile one answers from the bytes alone.
     */
    detectMimeType(path: string, name?: string): Promise<string | null>
    /** Lists all filenames in the managed storage directory. */
    listFiles(): Promise<string[]>
    /**
     * Ids whose bytes `writeFileData`, `adoptFile` or `copyFile` is putting in
     * the files folder now, before their fs row is recorded.
     */
    filesBeingWritten(): ReadonlySet<string>
    /** Creates the managed storage directory if it does not exist. */
    ensureStorageDirectory(): Promise<void>
    /**
     * Reports device-level free storage, which drives the paced copy throttle.
     * An adapter without `getDeviceSpace` reports ample free space, so the
     * storage-headroom branch never defers.
     */
    getDeviceSpace(): Promise<{ freeBytes: number }>
  }
  /** Library aggregate queries: counts, positions, and sorted ID lists. */
  library: {
    /** Returns the total number of active files. */
    fileCount(): Promise<number>
    /** Returns the total number of active media files. */
    mediaCount(): Promise<number>
    /** Returns the number of files with the given tag. */
    tagFileCount(tagId: string): Promise<number>
    /** Returns the number of files in the given directory. */
    directoryFileCount(directoryId: string): Promise<number>
    /** Returns the number of files not in any directory. */
    unfiledFileCount(): Promise<number>
    /** Returns the file count matching the given filter params. */
    countWithFilters(opts: LibraryQueryParams): Promise<number>
    /** Returns the 0-based position of a file in the sorted library. */
    filePosition(fileId: string, params: LibraryQueryParams): Promise<number>
    /** Returns a page of file IDs sorted according to the given params. */
    sortedFileIds(params: LibraryQueryParams, limit: number, offset: number): Promise<string[]>
  }
  /** Structured log storage: append, query, rotate, and clear logs. */
  logs: {
    /** Appends a log entry to the database. */
    append(entry: {
      timestamp: string
      level: string
      scope: string
      message: string
      data: string | null
    }): Promise<void>
    /** Appends multiple log entries in a single transaction. */
    appendMany(
      entries: {
        timestamp: string
        level: string
        scope: string
        message: string
        data: string | null
      }[],
    ): Promise<void>
    /** Reads log entries with optional level, scope, and limit filters. */
    read(opts?: { logLevel?: string; logScopes?: string[]; limit?: number }): Promise<any[]>
    /** Reads up to `limit` log entries with id greater than `sinceId`, oldest first. */
    readSinceId(
      sinceId: number,
      limit: number,
    ): Promise<
      {
        id: number
        timestamp: string
        level: string
        scope: string
        message: string
        data: string | null
      }[]
    >
    /** Returns the count of log entries matching the filters. */
    count(opts?: { logLevel?: string; logScopes?: string[] }): Promise<number>
    /** Deletes all log entries. */
    clear(): Promise<void>
    /** Deletes the oldest entries, keeping at most maxLogs; returns number deleted. */
    rotate(maxLogs: number): Promise<number>
    /** Returns all distinct log scopes present in the database. */
    availableScopes(): Promise<string[]>
  }
  /** Upload statistics queries. */
  stats: {
    /** Returns upload counts and byte totals for the given indexer. */
    uploadStats(indexerURL: string): Promise<UploadStats>
  }
  /**
   * The two-level imports/import_files tables that hold everything
   * pre-finalize (`files` is finalized-only). Reads drive the Imports screen
   * and the app-status count; writes are the scanner's claim/copy/finalize
   * loop plus create/addFiles from the import sources.
   */
  imports: {
    /** Lists imports, most recently active first, optionally filtered by source. */
    list(opts?: { source?: ImportSource; limit?: number }): Promise<ImportRow[]>
    /** A page of imports plus their summaries in one call (the Imports screen
     * read), issued back to back with no render between the two statements.
     * `limit` bounds the summary aggregate, which walks the children of every
     * import in the page. */
    listWithSummary(opts?: {
      limit?: number
      now?: number
    }): Promise<{ imports: ImportRow[]; summaries: ImportSummary[] }>
    /** Returns one import by id, or null. */
    get(id: string): Promise<ImportRow | null>
    /** Returns derived status + counts for the given import ids. `now` anchors
     * the retry-backoff fields; defaults to the wall clock. */
    summary(ids: string[], now?: number): Promise<ImportSummary[]>
    /** Returns the import_files rows of one import, newest-first. */
    files(importId: string, opts?: { limit?: number; search?: string }): Promise<ImportFileRow[]>
    /** Scanner candidate pool: ready pending rows (LIFO), newest-first. */
    pendingFiles(limit: number, now: number): Promise<ImportFileRow[]>
    /** The one non-`done` import of a source (still feeding or draining), or null. */
    inProgressImport(source: ImportSource): Promise<ImportRow | null>
    /** Count of in-flight (pending+active) import files, optionally scoped to one destination directory. */
    countInFlight(directoryId?: string): Promise<number>
    /** The import files claimed and being copied, and the bytes copied so far. */
    activeCopies(): Promise<{ files: number; bytesCopied: number }>
    /** Identity dedup: which of `mediaAssetIds` are already imported into `directoryId`. */
    getByMediaAssetIds(mediaAssetIds: string[], directoryId: string | null): Promise<Set<string>>
    /** Opens an import: inserts the imports row + its initial import_files in one txn. */
    create(imp: ImportRow, files: ImportFileRow[]): Promise<void>
    /** Adds more import_files to an open (sealed=0) import, bumping updatedAt. */
    addFiles(importId: string, files: ImportFileRow[]): Promise<void>
    /** Seals an import: its source is done feeding it. */
    seal(importId: string): Promise<void>
    /**
     * Seals every `sealed=0` import of `source` not fed in `idleMs` (vs `updatedAt`). new-photos
     * seal-on-idle after IMPORT_IDLE_SEAL_MS; seal-leftover-on-init uses `idleMs=0`.
     */
    sealIdle(source: ImportSource, idleMs: number, now: number): Promise<number>
    /**
     * new-photos get-or-create in one txn: append the new assets to the open import, wait if
     * the open import is sealed but still draining, or create a fresh one. `newImport` carries
     * `expectedCount = files.length`, `sealed=0`. Concurrent polls can never create a second
     * open import for the source.
     */
    appendToOpenImport(
      source: ImportSource,
      newImport: ImportRow,
      files: ImportFileRow[],
      now: number,
    ): Promise<AppendToOpenImportResult>
    /** Claims a pending row (flips it to active under a fresh token). Returns true if won. */
    claim(id: string, now: number, token: string): Promise<boolean>
    /** Records copy progress; the write only lands if the claim token still matches. */
    markProgress(id: string, bytes: number, token: string): Promise<void>
    /** Persists the computed hash/size/type/name onto the claimed row before
     * finalize (no-op if the claim token no longer matches). */
    recordHash(
      id: string,
      token: string,
      meta: { hash: ContentHash; size: number; type: string; name: string },
    ): Promise<void>
    /** Finalizes a claimed file into `files` (or marks it a content duplicate). */
    finalize(id: string, token: string): Promise<FinalizeResult>
    /** Marks a claimed file `unavailable` (source gone). */
    markUnavailable(id: string, token: string, reason: string): Promise<void>
    /**
     * Records a transient failure: backoff to pending, or terminal at the attempt cap.
     * `exhaustedState` is the terminal at exhaustion: `unavailable` for a source that
     * stays unretrievable, `failed` (default) for a processing error. `retryAt`
     * schedules the next try in place of the backoff.
     */
    markFailure(
      id: string,
      token: string,
      reason: string,
      now: number,
      exhaustedState?: 'failed' | 'unavailable',
      maxAttempts?: number,
      retryAt?: number,
    ): Promise<void>
    /** Cancels in-flight import files (the caller deletes their staged bytes). */
    cancel(ids: string[]): Promise<void>
    /**
     * Cancels a whole import: its in-flight (pending/active) rows become `cancelled`
     * via a single write (no unbounded read of children). Already-added files stay.
     */
    cancelImport(importId: string): Promise<void>
    /** Clears backoff on retrying rows so the scanner reclaims them now (all if no ids). */
    retry(ids?: string[]): Promise<void>
    /**
     * "Retry failed" for one import: returns its terminal `failed`/`unavailable`
     * rows to pending (attempts reset, backoff cleared) so the scanner reprocesses them.
     */
    retryFailed(importId: string): Promise<void>
    /**
     * Saves a refreshed `sourceRef` to the row under its active claim; the write
     * only lands if the claim token still matches. The resolver calls this when
     * a bookmark resolved but reported stale.
     */
    updateSourceRef(id: string, token: string, ref: string | null): Promise<void>
    /**
     * Deletes an import and CASCADE-drops its import_files. Returns the cleanup owed
     * afterwards: still-held source refs (rows plus the folder tree grant) for the
     * platform layer to release (Android persistable permissions; a no-op for iOS
     * bookmarks), and staged-copy uris whose temp bytes must be removed.
     */
    delete(id: string): Promise<{ refs: string[]; stagedUris: string[] }>
    /** Sweep: release stale claims, clamp clock-skew, seal abandoned imports.
     * Returns total changed rows (usually zero). */
    resetStale(claimOlderThanMs: number, sealOlderThanMs: number, now: number): Promise<number>
  }
  /** Persistent user settings: get and set typed configuration values. */
  settings: {
    /** Returns the configured indexer URL. */
    getIndexerURL(): Promise<string>
    /** Sets the indexer URL. */
    setIndexerURL(value: string): Promise<void>
    /** Returns whether the user has completed onboarding. */
    getHasOnboarded(): Promise<boolean>
    /** Sets the onboarding completion flag. */
    setHasOnboarded(value: boolean): Promise<void>
    /** Returns whether advanced settings are visible. */
    getShowAdvanced(): Promise<boolean>
    /** Sets the advanced settings visibility flag. */
    setShowAdvanced(value: boolean): Promise<void>
    /** Returns whether auto-scan uploads is enabled. */
    getAutoScanUploads(): Promise<boolean>
    /** Sets the auto-scan uploads flag. */
    setAutoScanUploads(value: boolean): Promise<void>
    /** Returns whether automatic sync-down of events is enabled. */
    getAutoSyncDownEvents(): Promise<boolean>
    /** Sets the auto sync-down events flag. */
    setAutoSyncDownEvents(value: boolean): Promise<void>
    /** Returns the current status display mode. */
    getStatusDisplayMode(): Promise<string>
    /** Sets the status display mode. */
    setStatusDisplayMode(value: string): Promise<void>
    /** Returns the directory used for photo imports. */
    getPhotoImportDirectory(): Promise<string>
    /** Sets the photo import directory. */
    setPhotoImportDirectory(value: string): Promise<void>
    /** Returns the currently active library tab. */
    getActiveLibraryTab(): Promise<string>
    /** Sets the active library tab. */
    setActiveLibraryTab(value: string): Promise<void>
    /** Returns the maximum concurrent download slots. */
    getMaxDownloads(): Promise<number>
    /** Sets the maximum concurrent download slots. */
    setMaxDownloads(value: number): Promise<void>
    /** Returns how long an uploaded file must go unused before eviction removes its local copy, in ms. */
    getCacheMinAge(): Promise<number>
    /** Sets that minimum age in ms. */
    setCacheMinAge(value: number): Promise<void>
    /**
     * The mount this library is shown in, or null when it has none. The host
     * app writes it each time it registers the mount. Setting another mount's
     * id, or null, deletes every record of what the previous one held.
     */
    getMount(): Promise<Mount | null>
    setMount(value: Mount | null): Promise<void>
    /** Where the last read of the mount's files ended, or null before the first. */
    getMountCursor(): Promise<MountCursorState | null>
    setMountCursor(value: MountCursorState | null): Promise<void>
    /** Returns the current log level. */
    getLogLevel(): Promise<string>
    /** Sets the log level. */
    setLogLevel(value: string): Promise<void>
    /** Returns the enabled log scopes. */
    getLogScopes(): Promise<string[]>
    /** Sets the enabled log scopes. */
    setLogScopes(value: string[]): Promise<void>
    /** Returns whether remote log forwarding is enabled. */
    getRemoteLogEnabled(): Promise<boolean>
    /** Sets the remote log forwarding flag. */
    setRemoteLogEnabled(value: boolean): Promise<void>
    /** Returns the configured remote log endpoint URL. */
    getRemoteLogEndpoint(): Promise<string>
    /** Sets the remote log endpoint URL. */
    setRemoteLogEndpoint(value: string): Promise<void>
    /** Returns the highest log id successfully shipped to the remote endpoint. */
    getRemoteLogCursor(): Promise<number>
    /** Sets the highest log id shipped to the remote endpoint. */
    setRemoteLogCursor(value: number): Promise<void>
    /** Returns the persistent per-install device identifier, generating one on first read. */
    getDeviceId(): Promise<string>
    /** Returns the timestamp of the last file system eviction run. */
    getFsEvictionLastRun(): Promise<number>
    /** Sets the timestamp of the last file system eviction run. */
    setFsEvictionLastRun(value: number): Promise<void>
    /** Returns the timestamp of the last orphan cleanup run. */
    getFsOrphanLastRun(): Promise<number>
    /** Sets the timestamp of the last orphan cleanup run. */
    setFsOrphanLastRun(value: number): Promise<void>
    /** Returns the timestamp of the last slab-prune run. */
    getPruneSlabsLastRun(): Promise<number>
    /** Sets the timestamp of the last slab-prune run. */
    setPruneSlabsLastRun(value: number): Promise<void>
    /** Returns the persisted upload-speed running totals, or null if none. */
    getUploadSpeedStats(): Promise<TransferSpeedSnapshot | null>
    /** Persists the upload-speed running totals. */
    setUploadSpeedStats(value: TransferSpeedSnapshot): Promise<void>
    /** Returns the persisted view settings (sort, layout, etc.). */
    getViewSettings(): Promise<Record<string, unknown>>
    /** Sets the view settings. */
    setViewSettings(value: Record<string, unknown>): Promise<void>
  }
  /** General-purpose key-value storage (non-sensitive). */
  storage: {
    /** Returns the value for a key, or null if not set. */
    getItem(key: string): Promise<string | null>
    /** Stores a value for a key. */
    setItem(key: string, value: string): Promise<void>
    /** Removes a key and its value. */
    removeItem(key: string): Promise<void>
  }
  /** Secure key-value storage for sensitive data (e.g., keys, tokens). */
  secrets: {
    /** Returns the secret value for a key, or null if not set. */
    getItem(key: string): Promise<string | null>
    /** Stores a secret value for a key. */
    setItem(key: string, value: string): Promise<void>
    /** Deletes a secret by key. */
    deleteItem(key: string): Promise<void>
  }
  /** Authentication: mnemonic validation, app key management, and connection flow. */
  auth: {
    /** Returns the stored mnemonic hash, or null if not set. */
    getMnemonicHash(): Promise<string | null>
    /** Hashes and stores the mnemonic. */
    setMnemonicHash(mnemonic: string): Promise<void>
    /** Validates a mnemonic against the stored hash. */
    validateMnemonic(mnemonic: string): Promise<'valid' | 'invalid' | 'none'>
    /** Removes the stored mnemonic hash. */
    clearMnemonicHash(): Promise<void>
    /** Returns the app key for an indexer, or null if not registered. */
    getAppKey(indexerUrl: string): Promise<Uint8Array | null>
    /** Stores the app key for an indexer. */
    setAppKey(indexerUrl: string, key: Uint8Array): Promise<void>
    /** Returns whether an app key exists for the given indexer. */
    hasAppKey(indexerUrl: string): Promise<boolean>
    /** Returns all indexer URLs that have a registered app key. */
    getRegisteredIndexerURLs(): Promise<string[]>
    /** Removes the app key for a single indexer, leaving any others intact. */
    clearAppKey(indexerUrl: string): Promise<void>
    /** Removes all stored app keys. */
    clearAppKeys(): Promise<void>
    /** Step-by-step connection builder for pairing with an indexer. */
    builder: {
      /** Initializes a new connection flow for the given indexer URL with app metadata. */
      create(indexerUrl: string, appMeta: string): Promise<void>
      /** Sends a connection request; returns the response URL. */
      requestConnection(): Promise<string>
      /** Submits the approval response received from the indexer. */
      setConnectionResponse(appKey: string, response: string): Promise<void>
      /** Blocks until the connection is approved or rejected. */
      waitForApproval(): Promise<void>
      /**
       * After approval, whether the approving account already has this app.
       * Null when the platform's SDK does not report it.
       */
      reconnecting(): Promise<boolean | null>
      /**
       * After approval, whether the mnemonic derives an app key the approving
       * account already has. Null when the platform's SDK does not report it.
       */
      matchesExistingAppKey(mnemonic: string): Promise<boolean | null>
      /** Attempts to connect using a hex-encoded app key directly. */
      connectWithKey(keyHex: string): Promise<boolean>
      /** Registers a new account with the given mnemonic; returns the app key hex. */
      register(mnemonic: string): Promise<string>
      /** Cancels the in-progress connection flow. */
      cancel(): void
    }
    /** Generates a new BIP-39 recovery phrase. */
    generateRecoveryPhrase(): Promise<string>
    /** Validates a recovery phrase, throwing if invalid. */
    validateRecoveryPhrase(phrase: string): Promise<void>
    /** Finalizes a successful connection by persisting the app key. */
    onConnected(appKeyHex: string, indexerUrl: string): Promise<void>
  }
  /** Sync state: tracks the current sync cursor and status. */
  sync: {
    /** Returns the current sync state snapshot. */
    getState(): SyncState
    /** Merges a partial update into the sync state. */
    setState(patch: Partial<SyncState>): void
    /** Reads the persisted sync-down cursor. */
    getSyncDownCursor(): Promise<ObjectsCursor | undefined>
    /** Persists the sync-down cursor (pass undefined to clear). */
    setSyncDownCursor(cursor: ObjectsCursor | undefined): Promise<void>
  }
  /** Upload entry tracking: register, update, and clear in-progress uploads. */
  uploads: {
    /** Returns the full uploads state snapshot. */
    getState(): UploadsState
    /** Returns a single upload entry by ID. */
    getEntry(id: string): UploadEntry | undefined
    /** Registers a new upload entry. */
    register(entry: UploadEntry): void
    /** Partially updates an upload entry. */
    update(id: string, patch: Partial<UploadEntry>): void
    /** Removes a single upload entry. */
    remove(id: string): void
    /** Removes multiple upload entries. */
    removeMany(ids: string[]): void
    /** Removes all upload entries. */
    clear(): void
    /** Registers multiple upload entries as queued. */
    registerMany(entries: Array<{ id: string; size: number; kind?: FileKind }>): void
    /** Sets upload status, clearing any previous error. No-op if entry does not exist. */
    setStatus(id: string, status: UploadStatus): void
    /** Marks an upload as failed with an error message. */
    setError(id: string, message: string): void
    /** Marks multiple uploads as uploading with batch info. */
    setBatchUploading(ids: string[], batchId: string): void
    /** Returns IDs of uploads that are actively being processed. */
    getActiveIds(): string[]
    /** Records whether the account had storage left at the uploader's last check. */
    setStorageFull(full: boolean): void
  }
  /** What an OS storage-provider shell reads: files and folders as flat items. */
  provider: {
    /** Returns one item by provider id, or null if nothing visible has that id. */
    item(id: string): Promise<ProviderItem | null>
    /**
     * Returns one page of a folder's contents, subfolders on the first page.
     * `folderId` is null for the mount root. Pass the returned cursor back
     * for the next page; its absence means the listing is complete.
     */
    list(folderId: string | null, cursor?: string): Promise<ProviderPage>
    /**
     * Returns what changed in a folder since `anchor`, plus the anchor to pass
     * next time. `WORKING_SET_ID` reads across every folder, the only scope
     * that can report a file moving out of one. A page is bounded, so
     * `hasMore` says whether to come straight back rather than wait for the
     * next signal.
     */
    changes(folderId: string | null, anchor: string): Promise<ProviderChanges>
    /**
     * Places a file's bytes at `destPath`, downloading them first if absent.
     * `destPath` must sit inside the host's handoff directory; bytes never
     * cross the call itself. A host that can read managed storage directly is
     * handed the path instead, when such a host exists. On a library with a
     * mount the cache copy stays until the system reports that it holds the
     * file.
     */
    fetch(id: string, destPath: string): Promise<ProviderFetchResult>
    /**
     * Places one byte range of a file at a path, for a shell serving a
     * seek. The range served is always the current version's, and the item
     * returned names it, so a caller can tell it from `version`, the content
     * version the system asked for. With `strict`, a caller that keeps ranges
     * of one version in a file and cannot take another, this rejects when
     * `version` is no longer the current one.
     */
    fetchRange(
      id: string,
      destPath: string,
      offset: number,
      length: number,
      version?: string,
      strict?: boolean,
    ): Promise<ProviderRangeResult>
    /** Bytes moved so far for an in-flight transfer of this item, never a fraction. */
    progress(id: string): Promise<ProviderProgress>
    /**
     * Creates a folder, or a file from bytes already staged at `srcPath` inside
     * the handoff directory. A created file is queued for upload, not uploaded
     * here, and is the next version of the file at that name, or a new file.
     *
     * `saved` is given by a shell for bytes it found saved while it was not
     * running: `at` is when they were saved, and `base` the content version
     * they were edited from. The bytes are stamped no earlier than `at`, later
     * than `base`, and later than another device's version that follows a
     * recorded move to this name. Bytes already there add nothing. Without
     * `saved` the bytes are stamped as saved now, after any file at that name.
     * Bytes that are not the current version answer `stale`.
     */
    create(
      parentId: string | null,
      name: string,
      kind: ProviderItemKind,
      srcPath?: string,
      saved?: { at: number; base: string | null },
    ): Promise<ProviderWriteResult>
    /**
     * Replaces a file's bytes from `srcPath` and queues it for upload, as a
     * new version. Bytes the current version already has make no version,
     * and are kept as its cache copy when it has none and is not on the
     * current indexer (`mount.resend`).
     *
     * `baseVersion` is the content version the caller's copy had before it
     * changed. Bytes matching it, when the file has a newer version, are a
     * late copy of the older one, make no version either, and are answered
     * with `stale`.
     */
    write(id: string, srcPath: string, baseVersion?: string | null): Promise<ProviderWriteResult>
    /** Renames and reparents in one call; moves a file's whole version stack. */
    rename(id: string, newParentId: string | null, newName: string): Promise<ProviderItem>
    /** Reversible delete. A folder cascades to the files inside it. */
    trash(id: string): Promise<void>
    /**
     * Takes a file `trash` put in the trash back out, as when the user puts
     * it back in the system's folder from the Recycle Bin. `version` is the
     * content version the caller holds, and only the trashed version with it
     * comes back, with the file's other versions trashed with it. The rest of
     * a deleted folder stays in the trash. A file with a live version
     * is answered as it is and nothing comes back, since the trash can hold
     * older versions of it. Answers the item, or null where no trashed
     * version of the file has that content version.
     */
    restore(id: string, version: string): Promise<ProviderItem | null>
    /**
     * Applies, in one transaction, what a shell found changed in its folder
     * while it was not running, by the rule `ops.applyProviderBatch`
     * states. Answers each file entry's outcome, in order.
     */
    applyBatch(batch: ProviderBatch): Promise<{ files: ProviderBatchOutcome[] }>
    /**
     * The current version's file id for each file item, in order. Folders and
     * ids with no visible file are left out.
     */
    fileIds(itemIds: string[]): Promise<string[]>
    /**
     * The 512px thumbnail of a file's current version, downloaded first if
     * only another device has it. For a recently changed file it waits a few
     * seconds for the thumbnail to sync. Throws while the file could get one
     * but none is available, and the file is re-reported in the change feed,
     * with its `modifiedAt` one second later, once its thumbnail is on this
     * device.
     */
    thumbnail(id: string): Promise<ProviderThumbnail>
    /**
     * Retries the thumbnails `thumbnail` failed to serve, downloading each at
     * background priority once its row has synced, backing off to once an
     * hour, until it lands or the file's version is replaced, removed or
     * downloaded. The list survives a restart. A host runs it on a timer while
     * connected. Aborting `signal`
     * returns without waiting for downloads in progress, which carry on.
     */
    retryThumbnails(signal?: AbortSignal): Promise<void>
    /**
     * The shell's notice that the system wrote files into the mount or
     * removed them, for a system that does not say which. The daemon reads
     * the mount's files early on its next check, no sooner than a minute
     * after its last early read, and once no pass is running.
     */
    mountChanged(): Promise<void>
    /**
     * Records that the user opened these files in the mount now. The system
     * reads its own copy without asking this device, so the eviction pass
     * would otherwise rank a file opened daily by when it was last downloaded.
     */
    touch(stackIds: string[]): Promise<void>
  }
  /**
   * The mount: the folder a file manager shows for this library, where the
   * operating system keeps its own copy of each file opened or created
   * there. These calls reach the system through the host's adapter. Each
   * resolves null when the library has no mount or the host has no adapter,
   * and rejects when the adapter could not run.
   */
  mount: {
    /**
     * Asks the system to remove its copies of the files `stackIds` names, at
     * most `MOUNT_DEHYDRATE_BATCH` of them, and returns what happened to
     * each. A file with no answer was not removed as far as this side knows.
     */
    dehydrate(
      stackIds: string[],
      signal?: AbortSignal,
    ): Promise<Record<string, DehydrateResult> | null>
    /** Asks the system to hand back the bytes of the files `stackIds` names, as `provider.write` calls. */
    resend(stackIds: string[], signal?: AbortSignal): Promise<Record<string, ResendResult> | null>
    /**
     * Reads which files the system holds whole: all of them with no `cursor`,
     * or what changed since it. Null also when the adapter cannot read the
     * mount now.
     */
    changes(cursor: string | null, signal?: AbortSignal): Promise<MountChanges | null>
  }
  /** The record of what the mount holds. Empty on a device with no mount. */
  mountCopies: {
    read(stackId: string): Promise<MountCopy | null>
    /** Records that the system holds `fileId` whole under `stackId`. */
    upsertWhole(copy: {
      stackId: string
      fileId: string
      bytes: number
      usedAt: number
    }): Promise<void>
    /** Records a range of `fileId` the system now holds. */
    addRange(range: {
      stackId: string
      fileId: string
      fileSize: number
      bytes: number
      usedAt: number
    }): Promise<void>
    /** Deletes the rows for `stackIds`, keeping any used at or after `usedBefore`, and returns those deleted. */
    delete(stackIds: string[], usedBefore?: number): Promise<MountCopy[]>
    deleteAll(): Promise<void>
    touch(stackIds: string[], usedAt: number): Promise<void>
    /** Moves the row for the version `fileId` to `stackId`, after a rename merged its stack into that one. */
    rekey(fileId: string, stackId: string): Promise<void>
    /** Bytes the mount holds of versions with no copy in the cache. */
    onlyBytes(): Promise<number>
    wholeStackIds(): Promise<string[]>
    /**
     * Records that the system holds each of `stackIds` whole, as the version
     * the file manager shows for it. A row already there keeps its last use.
     */
    markWhole(stackIds: string[], usedAt: number): Promise<void>
    /** Rows for files with no visible version, and ranges of a version no longer shown. */
    staleStackIds(): Promise<string[]>
    /** Mount copies the system may be asked to remove, least recently used first. */
    candidates(
      indexerURL: string,
      thresholdUsedAt: number,
      after: MountCursor | null,
      limit: number,
    ): Promise<MountCandidate[]>
    /** Cache copies of versions on `indexerURL` that the mount also holds whole, in id order. */
    secondCopies(
      indexerURL: string,
      opts: { fileIds?: string[]; after: string | null; limit: number },
    ): Promise<SecondCopy[]>
    /** Files only the mount holds whose shown version has no object on `indexerURL`. */
    stranded(indexerURL: string, limit: number): Promise<{ stackId: string; fileId: string }[]>
  }
  /** Download management: queue, track, cancel, and read downloaded files. */
  downloads: {
    /** Returns the full downloads state snapshot. */
    getState(): DownloadsState
    /** Returns a single download entry by ID. */
    getEntry(id: string): DownloadEntry | undefined
    /**
     * True when the background queue dropped this file's last download and
     * nothing has asked for the file since. cancelAll forgets every drop.
     */
    wasDropped(id: string): boolean
    /**
     * True when the device has room for `sizes` (in bytes) plus the
     * preserved-disk reserve. Reads device free space (an async probe), returns
     * a verdict rather than throwing. Callers check it up front and bail with a
     * message when it is false. Fails open when free space can't be read. Cheap
     * but not free; call once per user action, not per item.
     */
    checkSpaceFor(sizes: number[]): Promise<boolean>
    /**
     * Downloads a file to local storage. A call for a file already downloading
     * joins that download, and a `user` call raises one waiting as `background`
     * to `user`, so it can no longer be dropped. A `background` download the
     * queue drops resolves without downloading anything.
     */
    downloadFile(fileId: string, priority: DownloadPriority): Promise<void>
    /** Resolves a share URL via the SDK and downloads its contents to local storage. */
    downloadFromShareUrl(id: string, url: string): Promise<void>
    /** Cancels a single in-progress download. */
    cancel(id: string): void
    /**
     * Cancels all in-progress downloads and resolves once each has settled,
     * including one that was moving its file into place.
     */
    cancelAll(): Promise<void>
    /** Sets the maximum concurrent download slots and persists the value. */
    setMaxSlots(n: number): Promise<void>
    /**
     * Applies a download count the user saved, at startup, carrying over one
     * saved before the current setting existed unless it is the old default
     * of 2. An install that never chose one saves nothing, so it follows
     * `DEFAULT_MAX_DOWNLOADS` as it changes.
     */
    restoreMaxSlots(): Promise<void>
  }
  /** The local file cache. */
  cache: {
    /**
     * Runs one eviction pass now, with the configured hold time.
     * While a pass is already running, resolves with that pass's result rather
     * than starting a second one.
     */
    evict(): Promise<CacheEvictionResult | undefined>
    /**
     * Removes the local copy of every file already uploaded to the current
     * indexer, however recently used, as Clear local
     * files does on mobile. Files not uploaded yet are kept. A scheduled pass
     * running at the time finishes first.
     */
    clear(): Promise<CacheEvictionResult | undefined>
    /**
     * Starts `clear` without waiting for it, for a window that follows it
     * through `clearState`, and returns that state as it stands once the
     * clear is asked for, already running. A clear can take minutes when the
     * mount holds copies of many files. A failure is logged.
     */
    startClear(): Promise<ClearState>
    /** Whether a clear is running, and what the last one to finish freed. */
    clearState(): Promise<ClearState>
    /**
     * Bytes of this library's files on this device: the cache, plus what the
     * mount holds of versions with no copy in the cache.
     */
    bytesOnDevice(): Promise<number>
  }
  /** Share URL operations: resolve, preview, pin, and create share links. */
  shares: {
    /** Returns serializable metadata (size) for a share URL. */
    getMetadata(url: string): Promise<{ size: number }>
    /** Downloads the first N bytes of a shared object for MIME sniffing. */
    downloadFirstBytes(url: string, byteCount: number): Promise<Uint8Array>
    /** Pins a shared URL to the current indexer and returns the new local object. */
    pin(url: string, fileId: string): Promise<LocalObject>
    /**
     * The files named by these ids, as the view that makes a link lists them
     * before it is made, in ShareFile's order. An id with no file row is left
     * out.
     */
    filesToShare(fileIds: string[]): Promise<ShareFile[]>
    /**
     * Makes a link that opens these files on the share page. Any version id of
     * a file names the file, and a file named twice is shared once.
     * `expiresAt` is milliseconds since the epoch and has to be in the
     * future, or is null for a link that never expires. `mode` is what the
     * link shows from then on, as ShareLinkMode describes, and is fixed once
     * the link is made.
     */
    createLink(
      fileIds: string[],
      opts: { expiresAt: number | null; mode: ShareLinkMode },
    ): Promise<ShareLink>
    /**
     * The links on the current indexer that have not expired, newest first,
     * each with its files in ShareFile's order.
     */
    links(): Promise<ShareLink[]>
    addLinkFiles(publicKey: string, fileIds: string[]): Promise<void>
    /** Takes every version of these files off the link. */
    removeLinkFiles(publicKey: string, fileIds: string[]): Promise<void>
    /** Deletes the link on the indexer. Anyone holding it can no longer open it. */
    revokeLink(publicKey: string): Promise<void>
    /**
     * One pass that moves every `latest` link to its files' current versions,
     * and attaches files a `snapshot` link was waiting on. A call made while a
     * pass waits to start shares that pass, unless it asks for `refresh` and
     * the waiting pass does not, which queues one more. With `refresh`, or
     * when the last listing is older than SHARE_LINKS_REFRESH_INTERVAL, it
     * first lists the account's keys, which is how links made, changed or
     * revoked on other devices arrive.
     */
    syncLinks(opts?: { refresh?: boolean }): Promise<void>
    /**
     * Lists the account's keys, runs a sync pass, then moves older versions to
     * the trash with `files.trashOlderVersions`, all in the queue link changes
     * wait in. A link made on another device is then known before a version
     * it shows could be trashed, and a link made here cannot pick a version
     * between the trash reading it and trashing it. Returns how many versions
     * it moved.
     */
    syncLinksAndTrashOlderVersions(): Promise<number>
  }
  /** Connection state: tracks whether the app is connected to an indexer. */
  connection: {
    /** Returns the current connection state snapshot. */
    getState(): ConnectionState
    /** Merges a partial update into the connection state. */
    setState(patch: Partial<ConnectionState>): void
  }
  /** Initialization state: tracks app startup steps and progress. */
  init: {
    /** Returns the current initialization state snapshot. */
    getState(): InitState
    /** Merges a partial update into the init state. */
    setState(patch: Partial<InitState>): void
    /** Adds or updates an initialization step. */
    setStep(step: InitStep): void
    /** Removes an initialization step by ID. */
    removeStep(id: string): void
  }
  /** Upload queue: enqueue files for background uploading. */
  uploader: {
    /** Enqueues files by ID for upload; returns counts of queued and skipped files. */
    enqueueByIds(fileIds: string[]): Promise<{ queued: number; skipped: number }>
    /** Enqueues files with explicit URIs for upload. */
    enqueueWithUri(
      entries: Array<{
        fileId: string
        fileUri: string
        size: number
      }>,
    ): Promise<void>
    /**
     * Queues the version a Finder save of `stackId` made, unless the file was
     * saved moments before, in which case the upload waits for the saves to
     * stop, or for the cap, and a newer save replaces it.
     */
    enqueueSave(stackId: string, versionId: string): Promise<void>
    /**
     * Takes a file off the upload queue unless a batch already holds it.
     * Returns `held` when a batch holds it, `withdrawn` when it was queued or
     * waiting to retry and is now off the queue, or was a Finder save held
     * back for a repeat save, and `absent` when the uploader had no entry
     * for it. A withdrawn file stays off the queue
     * until it is enqueued again, since the poll takes it again only while
     * auto-scan uploads are on.
     */
    withdraw(fileId: string): 'held' | 'withdrawn' | 'absent'
    /** Shuts down the upload manager, waiting for in-flight uploads to finish. */
    shutdown(): Promise<void>
    /** Returns whether the upload manager is actively processing. */
    isRunning(): boolean
    /**
     * Returns the running-average upload throughput, measured over
     * in-flight upload time only (queue and packing gaps excluded) and
     * persisted across sessions, or null until enough transfer has been
     * measured.
     */
    uploadSpeed(): UploadSpeed | null
    /** Returns the current batch being packed, or null if idle. */
    currentBatch(): {
      batchId: string
      files: Array<{ fileId: string; name: string; size: number }>
    } | null
  }
  /** Returns the list of known hosts from the indexer. */
  hosts(): Promise<Host[]>
  /** Returns the current account info from the indexer. */
  account(): Promise<Account>
  /** SWR caches for all domains, used by UI hooks for cache invalidation. */
  caches: AppCaches
}

/**
 * The database-backed namespaces, which a transaction binds to its own handle.
 * `thumbnails.read` is left out because it can download, which no
 * transaction should wait on.
 */
export type DatabaseNamespaces = { thumbnails: Omit<AppService['thumbnails'], 'read'> } & Omit<
  AppService,
  | 'thumbnails'
  | 'settings'
  | 'storage'
  | 'secrets'
  | 'auth'
  | 'caches'
  | 'sync'
  | 'uploads'
  | 'provider'
  | 'mount'
  | 'downloads'
  | 'cache'
  | 'shares'
  | 'connection'
  | 'init'
  | 'uploader'
  | 'hosts'
  | 'account'
  | 'optimize'
>

/** Non-serializable APIs that cannot cross an IPC/RPC boundary. Only used by bootstrap code. */
export interface AppServiceInternal {
  /** How much memory uploads and downloads may hold. */
  transferBudget: TransferMemoryBudget
  /** Injects the live SDK instance after auth completes. */
  setSdk(sdk: SdkAdapter | null): void
  /** Returns the current SDK instance, or null if not connected. */
  getSdk(): SdkAdapter | null
  /** Returns the SDK instance, throwing if not connected. */
  requireSdk(): SdkAdapter
  /** Wires the UploadManager with a live SDK reference. */
  initUploader(): void
  /**
   * Fires when the library, the connection or sync state changes. The wire's
   * view: paced, so a burst of writes crosses it once and a long run of them
   * still crosses it while it runs.
   */
  events: ChangeSource & { dispose(): void }
  /**
   * Runs `fn` as one database transaction. `tx` is the database facade bound to
   * it, so every call through `tx` lands inside the transaction. `fn` must not
   * call the app facade: on node that throws TransactionMisuseError, and on
   * mobile the call waits for `fn`'s own transaction and never settles.
   */
  withTransaction(fn: (tx: DatabaseNamespaces) => Promise<void>): Promise<void>
  /**
   * `cache.evict` for the daemon's scheduler, which can abort the pass. Shares
   * its single flight, so a request over the socket joins a scheduled pass.
   */
  evictCache(signal?: AbortSignal): Promise<CacheEvictionResult | undefined>
  /**
   * Reads the mount's files now, through the same single flight as the
   * eviction pass, when the shell said files changed, no such read ran
   * in the last minute and no pass is running. A no-op otherwise, and on
   * hosts with no mount adapter.
   */
  syncMountIfHinted(signal?: AbortSignal): Promise<void>
  /**
   * Asks the system to hand back files only the mount holds that have no
   * object on the current indexer, so they can upload. A no-op on hosts with
   * no mount adapter.
   */
  restoreFromMount(signal?: AbortSignal): Promise<void>
  /**
   * Aborts the eviction pass running now, whoever started it, and resolves
   * once it has stopped. The daemon calls it before closing the database.
   */
  stopEviction(): Promise<void>
}
