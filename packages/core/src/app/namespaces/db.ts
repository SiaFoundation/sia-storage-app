import type { CryptoAdapter } from '../../adapters/crypto'
import type { DatabaseAdapter } from '../../adapters/db'
import type { ThumbnailAdapter } from '../../adapters/thumbnail'
import * as ops from '../../db/operations'
import { toContentHash } from '../../lib/contentHash'
import { normalizeName, withNormalizedName } from '../../lib/names'
import type { AdoptFileHashed, AdoptFilePlain, FsIOAdapter } from '../../services/fsFileUri'
import type { LocalCopyLock } from '../../services/localCopyLock'
import { getFsFileUri } from '../../services/fsFileUri'
import type { FileMetadata } from '../../types/files'
import { IMPORTS_CACHE_COALESCE_MS, TRASH_AUTO_PURGE_AGE } from '../../config'
import { createCoalescer } from '../../lib/coalescer'
import type { AppCaches, AppService, DatabaseNamespaces } from '../service'

function parseLogRow(row: {
  timestamp: string
  level: string
  scope: string
  message: string
  data: string | null
}) {
  let data: Record<string, unknown> | undefined
  if (row.data) {
    try {
      data = JSON.parse(row.data)
    } catch {}
  }
  return {
    timestamp: row.timestamp,
    level: row.level,
    scope: row.scope,
    message: row.message,
    data,
  }
}

/** Builds the database-backed namespaces: tags, files, directories, thumbnails, localObjects, fs, library, logs, stats. */
export function buildDbNamespaces(
  db: DatabaseAdapter,
  caches: AppCaches,
  uploads: AppService['uploads'],
  fsIO: FsIOAdapter,
  adapters?: {
    crypto?: CryptoAdapter
    thumbnail?: ThumbnailAdapter
    detectMimeType?: (path: string, name?: string) => Promise<string | null>
    localCopyLock?: LocalCopyLock
    usedAtUpdateIntervalMs?: number
  },
): DatabaseNamespaces {
  // Runs after any copy's bytes land: records the cache row, then corrects
  // files.size to the real on-disk length (Android often reports the wrong
  // size at import). updatedAt is preserved, because the size fix is not an
  // edit another device should see as newer.
  async function recordCopiedMeta(
    file: { id: string; type: string },
    size: number,
    usedAt?: number,
  ) {
    await db.withTransactionAsync(async (tx) => {
      const previous = await ops.readFsMeta(tx, file.id)
      await ops.upsertFsMeta(tx, {
        fileId: file.id,
        size,
        addedAt: previous?.addedAt ?? Date.now(),
        usedAt: usedAt ?? Date.now(),
      })
      // Writing the file to disk told us its real size; it is not an edit, so the clock stays put.
      await ops.updateFile(tx, { id: file.id, size }, { updatedAt: 'preserve' })
    })
  }

  async function removeNow(file: { id: string; type: string }) {
    await fsIO.remove(file.id, file.type)
    await ops.deleteFsMeta(db, file.id)
    // Callers read on-device state from here, not from the fsMeta row, so a
    // stale entry hands out the path of a file that no longer exists.
    await caches.fsFileUri.set(null, file.id)
  }

  async function removeFile(
    file: { id: string; type: string },
    opts?: { skipIfLocked?: boolean },
  ): Promise<boolean> {
    const lock = adapters?.localCopyLock
    if (!opts?.skipIfLocked || !lock) {
      await removeNow(file)
      return true
    }
    return (await lock.tryRun(file.id, () => removeNow(file))).ran
  }

  // Finds the stack a file belongs to and acts on it in one transaction, so a
  // rename committed in between cannot send the change to the stack it left.
  // Resolves to the ids acted on, none when the file is gone or in the trash.
  // A trashed file is in no folder, and its name with no folder would name a
  // live file at the top of the library.
  async function forStack(
    id: string,
    act: (
      tx: DatabaseAdapter,
      stack: { name: string; directoryId: string | null },
    ) => Promise<string[]>,
  ): Promise<string[]> {
    let ids: string[] = []
    await db.withTransactionAsync(async (tx) => {
      const stack = await ops.queryFileStackKey(tx, id)
      ids = stack && stack.trashedFrom === null ? await act(tx, stack) : []
    })
    return ids
  }

  // The log appender puts a rejected batch back on its queue and writes it
  // with the next one, so a log write has no reason to wait at the gate.
  const logsDb = db.failFast?.() ?? db

  function invalidateLibrary() {
    caches.library.invalidateAll()
    caches.libraryVersion.invalidate()
  }

  // Trashing or deleting a folder's last file deletes the folder, and a
  // restore creates its folder again, so these refresh the folder lists too.
  function invalidateLibraryAndFolders() {
    caches.directories.invalidateAll()
    invalidateLibrary()
  }

  // Trashing or deleting a file takes its thumbnails with it, and the uploader
  // queues each thumbnail under its own id, so both leave the uploads store.
  // The uploader skips a queued file whose entry is gone.
  async function dropUploads(ids: string[]) {
    if (ids.length === 0) return
    // The files go first, so the uploader cannot take one while the
    // thumbnail lookup below waits.
    uploads.removeMany(ids)
    const thumbs = await thumbnailsOf(ids)
    uploads.removeMany(thumbs.map((t) => t.id))
  }

  // In batches, since each id is a bound parameter and a folder or the whole
  // trash can hold more files than one statement allows.
  async function thumbnailsOf(ids: string[]) {
    const thumbs = []
    for (let i = 0; i < ids.length; i += 500) {
      thumbs.push(...(await ops.queryThumbnailFileInfoByFileIds(db, ids.slice(i, i + 500))))
    }
    return thumbs
  }

  async function tombstoneAndCleanup(files: { id: string; type: string }[]) {
    if (files.length === 0) return
    const ids = files.map((f) => f.id)
    await dropUploads(ids)
    await ops.tombstoneFilesAndThumbnails(db, ids)
    caches.directories.invalidateAll()
    await removeTombstoned(files)
  }

  /**
   * Removes the bytes of files already tombstoned, and their thumbnails'.
   * Trashing took them off the upload queue, so files from the trash need
   * nothing more.
   */
  async function removeTombstoned(files: { id: string; type: string }[]) {
    if (files.length === 0) return
    const thumbs = await thumbnailsOf(files.map((f) => f.id))
    await Promise.all([...files, ...thumbs].map((f) => fsNamespace.removeFile(f)))
    invalidateLibrary()
  }

  // Bytes land in the files folder before their fs row, and the orphan scan
  // deletes listed bytes that have neither an fs row nor a files row. It
  // skips these ids so it cannot catch a new thumbnail in that gap. Each id
  // counts its writes, so one finishing does not clear an id another write
  // of the same file still holds.
  const writesInFlight = new Map<string, number>()
  async function whileWriting<T>(fileId: string, write: () => Promise<T>): Promise<T> {
    writesInFlight.set(fileId, (writesInFlight.get(fileId) ?? 0) + 1)
    try {
      return await write()
    } finally {
      const left = (writesInFlight.get(fileId) ?? 1) - 1
      if (left > 0) writesInFlight.set(fileId, left)
      else writesInFlight.delete(fileId)
    }
  }

  // adoptFile through the fs adapter, then record fsMeta. Overloaded to mirror
  // the adapter: hashed by default, size-only with { hash: false }.
  async function adoptFileWithMeta(
    file: { id: string; type: string },
    sourceUri: string,
  ): Promise<AdoptFileHashed>
  async function adoptFileWithMeta(
    file: { id: string; type: string },
    sourceUri: string,
    opts: { hash: false },
  ): Promise<AdoptFilePlain>
  async function adoptFileWithMeta(
    file: { id: string; type: string },
    sourceUri: string,
    opts?: { hash: false },
  ): Promise<AdoptFileHashed | AdoptFilePlain> {
    return whileWriting(file.id, async () => {
      if (!fsIO.adoptFile) throw new Error('adoptFile not implemented')
      const result = opts
        ? await fsIO.adoptFile(file, sourceUri, opts)
        : await fsIO.adoptFile(file, sourceUri)
      const now = Date.now()
      await ops.upsertFsMeta(db, { fileId: file.id, size: result.size, addedAt: now, usedAt: now })
      return result
    })
  }

  const fsNamespace: AppService['fs'] = {
    readMeta: (fileId) => ops.readFsMeta(db, fileId),
    upsertMeta: (row) => ops.upsertFsMeta(db, row),
    deleteMeta: (fileId) => ops.deleteFsMeta(db, fileId),
    deleteMetaBatch: (fileIds) => ops.deleteManyFsMeta(db, fileIds),
    updateMetaUsedAt: (fileId, usedAt) => ops.updateFsMetaUsedAt(db, fileId, usedAt ?? Date.now()),
    calcTotalSize: () => ops.queryFsMetaTotalSize(db),
    calcNotBackedUpSize: (indexerURL) => ops.queryFsMetaNotBackedUpSize(db, indexerURL),
    evictionCandidates: (indexerURL, thresholdUsedAt, after, limit, thumbnails) =>
      ops.queryEvictionCandidates(db, indexerURL, thresholdUsedAt, after, limit, thumbnails),
    nonCurrentCachedFiles: (thresholdUsedAt, after, limit) =>
      ops.queryNonCurrentCachedFiles(db, thresholdUsedAt, after, limit),
    trashedCachedFiles: (indexerURL, after, limit) =>
      ops.queryTrashedCachedFiles(db, indexerURL, after, limit),
    findOrphanedFileIds: (fileIds, opts) => ops.queryOrphanedFileIds(db, fileIds, opts),
    liveFileTypes: (fileIds) => ops.queryLiveFileTypes(db, fileIds),
    inFlightImportFileIds: (fileIds) => ops.queryInFlightImportFileIds(db, fileIds),
    getFileUri: (file, opts) =>
      getFsFileUri(db, file, fsIO, {
        usedAtUpdateInterval: adapters?.usedAtUpdateIntervalMs,
        recordUse: opts?.recordUse,
      }),
    uri: (file) => fsIO.uri(file.id, file.type),
    sizeOnDisk: async (file) => {
      const size = await fsIO.size(file.id, file.type)
      // `fsIO.size` returns a null value both for `not_found` and for
      // `stat_error`. A failed stat throws here, because returning null would
      // tell the caller the bytes are gone when they may still be on disk.
      if (size.error === 'stat_error') throw new Error(`Could not stat local file ${file.id}`)
      return size.value
    },
    removeFile,
    removeFileByPath: async (path) => (fsIO.removeByPath ? fsIO.removeByPath(path) : 0),
    copyFile: async (file, sourceUri, opts) =>
      whileWriting(file.id, async () => {
        const result = await fsIO.copy(file, sourceUri)
        await recordCopiedMeta(file, result.size, opts?.usedAt)
        return result
      }),
    importCopy: async (file, sourceUri, opts) => {
      const result = await fsIO.importCopy(file, sourceUri, {
        claimToken: opts.claimToken,
        signal: opts.signal,
        onProgress: opts.onProgress,
        move: opts.move,
      })
      await recordCopiedMeta(file, result.size, opts.usedAt)
      return result
    },
    writeFileData: async (file, data) => {
      return whileWriting(file.id, async () => {
        if (!fsIO.writeFile) throw new Error('writeFile not implemented')
        const result = await fsIO.writeFile(file, data)
        const hash = adapters?.crypto ? toContentHash(await adapters.crypto.sha256(data)) : ''
        await ops.upsertFsMeta(db, {
          fileId: file.id,
          size: result.size,
          addedAt: Date.now(),
          usedAt: Date.now(),
        })
        return { uri: result.uri, size: result.size, hash }
      })
    },
    adoptFile: adoptFileWithMeta,
    renameToType: (file, newType) => fsIO.renameToType(file, newType),
    listFiles: () => fsIO.list(),
    filesBeingWritten: () => new Set(writesInFlight.keys()),
    ensureStorageDirectory: () => fsIO.ensureDirectory(),
    getDeviceSpace: async () => {
      // Without a platform capability, report ample space so the
      // storage-headroom branch never defers; the upload-backlog branch still
      // applies (integration/core run without a real device).
      if (!fsIO.getDeviceSpace) {
        return { freeBytes: Number.MAX_SAFE_INTEGER }
      }
      return fsIO.getDeviceSpace()
    },
    detectMimeType: async (path, name) => {
      if (!adapters?.detectMimeType) return null
      return adapters.detectMimeType(path, name)
    },
  }

  // Returns the push metadata plus the row's deletedAt (getMetadata's type omits
  // it); sync-up needs deletedAt to catch a tombstone that landed mid-round-trip.
  const readMetadataWithDeleted = async (
    id: string,
  ): Promise<{ metadata: FileMetadata; deletedAt: number | null } | null> => {
    const record = await ops.readFile(db, id)
    if (!record) return null
    let metadata: FileMetadata = record
    if (record.kind === 'file') {
      const tags = await ops.queryTagNamesForFile(db, id)
      if (tags && tags.length > 0) metadata = { ...metadata, tags }
      // A trashed file is in no folder, and publishes the one it restores to.
      const trash = await ops.queryTrashLocation(db, id)
      if (trash) {
        metadata = { ...metadata, directory: trash.directory }
        if (trash.trashedFolder) metadata = { ...metadata, trashedFolder: trash.trashedFolder }
      } else {
        const directory = await ops.queryDirectoryPathForFile(db, id)
        if (directory) metadata = { ...metadata, directory }
      }
    }
    return { metadata, deletedAt: record.deletedAt }
  }

  const importsCoalesced = caches.imports.coalesced(IMPORTS_CACHE_COALESCE_MS)
  function invalidateImports() {
    importsCoalesced.invalidateAll()
  }
  // The scanner calls finalize once per file, up to 20 a tick during a drain;
  // the coalescer keeps consumers refreshing once a second through it. Every
  // other invalidateLibrary caller fires once per operation and calls it
  // directly: an interactive change must not wait out another change's window.
  const libraryCoalesced = createCoalescer(invalidateLibrary, IMPORTS_CACHE_COALESCE_MS)

  return {
    imports: {
      list: (opts) => ops.queryImports(db, opts),
      listWithSummary: (opts) =>
        ops.queryImportsWithSummary(db, opts?.now ?? Date.now(), opts?.limit),
      get: (id) => ops.queryImportById(db, id),
      summary: (ids, now) => ops.queryImportSummary(db, ids, now ?? Date.now()),
      files: (importId, opts) =>
        ops.queryImportFiles(db, { importId, limit: opts?.limit, search: opts?.search }),
      pendingFiles: (limit, now) => ops.queryPendingImportFiles(db, { limit, now }),
      inProgressImport: (source) => ops.queryInProgressImport(db, source),
      countInFlight: (directoryId) => ops.countInFlight(db, directoryId),
      activeCopies: () => ops.queryActiveImportCopies(db),
      getByMediaAssetIds: (mediaAssetIds, directoryId) =>
        ops.queryImportFilesByMediaAssetIds(db, mediaAssetIds, directoryId),
      create: async (imp, files) => {
        await db.withTransactionAsync(async (tx) => {
          await ops.insertImport(tx, imp)
          await ops.insertManyImportFiles(tx, files.map(withNormalizedName))
        })
        invalidateImports()
      },
      addFiles: async (importId, files) => {
        if (files.length === 0) return
        await ops.addFilesToImport(db, importId, files.map(withNormalizedName))
        invalidateImports()
      },
      seal: async (id) => {
        await ops.sealImport(db, id)
        invalidateImports()
      },
      sealIdle: async (source, idleMs, now) => {
        const sealed = await ops.sealIdleImports(db, source, idleMs, now)
        if (sealed > 0) invalidateImports()
        return sealed
      },
      appendToOpenImport: async (source, newImport, files, now) => {
        const result = await ops.appendToOpenImportOrCreate(
          db,
          source,
          newImport,
          files.map(withNormalizedName),
          now,
        )
        invalidateImports()
        return result
      },
      claim: async (id, now, token) => {
        const won = await ops.claimImportFile(db, id, now, token)
        if (won) invalidateImports()
        return won
      },
      markProgress: async (id, bytes, token) => {
        await ops.markImportFileProgress(db, id, bytes, token)
        invalidateImports()
      },
      recordHash: async (id, token, meta) => {
        await ops.recordImportFileHash(db, id, token, meta)
        invalidateImports()
      },
      finalize: async (id, token) => {
        const result = await ops.finalizeImportFile(db, id, token)
        libraryCoalesced.trigger()
        invalidateImports()
        return result
      },
      markUnavailable: async (id, token, reason) => {
        await ops.markImportFileUnavailable(db, id, token, reason)
        invalidateImports()
      },
      markFailure: async (id, token, reason, now, exhaustedState, maxAttempts, retryAt) => {
        await ops.markImportFileFailure(
          db,
          id,
          token,
          reason,
          now,
          exhaustedState,
          maxAttempts,
          retryAt,
        )
        invalidateImports()
      },
      cancel: async (ids) => {
        await ops.cancelImportFiles(db, ids)
        invalidateImports()
      },
      cancelImport: async (importId) => {
        await ops.cancelInFlightImportFiles(db, importId)
        invalidateImports()
      },
      retry: async (ids) => {
        await ops.retryImportFiles(db, ids)
        invalidateImports()
      },
      retryFailed: async (importId) => {
        await ops.rependTerminalImportFiles(db, importId)
        invalidateImports()
      },
      updateSourceRef: (id, token, ref) => ops.updateImportSourceRef(db, id, token, ref),
      delete: async (id) => {
        const cleanup = await ops.deleteImport(db, id)
        invalidateImports()
        return cleanup
      },
      resetStale: async (claimOlderThanMs, sealOlderThanMs, now) => {
        const changed = await ops.resetStaleImportFiles(db, claimOlderThanMs, sealOlderThanMs, now)
        if (changed > 0) invalidateImports()
        return changed
      },
    },
    tags: {
      getAll: () => ops.queryAllTagsWithCounts(db),
      getForFile: (fileId) => ops.queryTagsForFile(db, fileId),
      getNamesForFile: (fileId) => ops.queryTagNamesForFile(db, fileId),
      search: (query, limit) => ops.queryTagsByPrefix(db, query, limit ?? 10),
      isFavorite: (fileId) => ops.queryIsFavorite(db, fileId),
      add: async (fileId, tagName) => {
        await ops.addTagToFile(db, fileId, normalizeName(tagName))
        caches.tags.invalidateAll()
        caches.libraryVersion.invalidate()
      },
      addToFiles: async (fileIds, tagName) => {
        if (fileIds.length === 0) return
        await ops.addTagToFiles(db, fileIds, normalizeName(tagName))
        caches.tags.invalidateAll()
        caches.libraryVersion.invalidate()
      },
      remove: async (fileId, tagId) => {
        await ops.removeTagFromFile(db, fileId, tagId)
        caches.tags.invalidateAll()
        caches.libraryVersion.invalidate()
      },
      toggleFavorite: async (fileId) => {
        await ops.toggleFavorite(db, fileId)
        caches.tags.invalidateAll()
        caches.libraryVersion.invalidate()
      },
      rename: async (tagId, name) => {
        await ops.renameTag(db, tagId, normalizeName(name))
        caches.tags.invalidateAll()
        caches.libraryVersion.invalidate()
      },
      delete: async (tagId) => {
        await ops.deleteTag(db, tagId)
        caches.tags.invalidateAll()
        caches.libraryVersion.invalidate()
      },
      create: async (name) => {
        const tag = await ops.insertTag(db, normalizeName(name))
        caches.tags.invalidateAll()
        return tag
      },
      getOrCreate: async (name) => {
        const tag = await ops.getOrCreateTag(db, normalizeName(name))
        caches.tags.invalidateAll()
        return tag
      },
      ensureSystemTags: () => ops.ensureSystemTags(db),
      syncFromMetadata: async (fileId, tagNames, opts) => {
        if (tagNames === undefined) return
        await ops.syncTagsFromMetadata(db, fileId, tagNames.map(normalizeName))
        if (!opts?.skipInvalidation) {
          caches.tags.invalidateAll()
          caches.libraryVersion.invalidate()
        }
      },
      syncManyFromMetadata: async (entries, opts) => {
        await ops.syncManyTagsFromMetadata(
          db,
          entries.map((e) => ({ ...e, tagNames: e.tagNames.map(normalizeName) })),
        )
        if (!opts?.skipInvalidation) {
          caches.tags.invalidateAll()
          caches.libraryVersion.invalidate()
        }
      },
    },
    files: {
      getById: (id) => ops.readFile(db, id),
      getMetadata: async (id) => (await readMetadataWithDeleted(id))?.metadata ?? null,
      getMetadataForSync: (id) => readMetadataWithDeleted(id),
      getByIds: (ids) => ops.readFilesByIds(db, ids),
      getByObjectId: (objectId, indexerURL) => ops.readFileByObjectId(db, objectId, indexerURL),
      getCurrentByNamesInDirectory: (names, directoryId) =>
        ops.readCurrentFilesByNamesInDirectory(db, names.map(normalizeName), directoryId),
      getRawPhotosStoredAsTiff: () => ops.readRawPhotosStoredAsTiff(db),
      getByName: (name) => ops.readFileByName(db, normalizeName(name)),
      getByNameInUnfiled: (name) => ops.readFileByNameInUnfiled(db, normalizeName(name)),
      getByNameInDirectoryPath: (name, directoryPath) =>
        ops.readFileByNameInDirectoryPath(db, normalizeName(name), normalizeName(directoryPath)),
      getByContentHash: (hash) => ops.readFileByContentHash(db, hash),
      getByContentHashes: (hashes) => ops.readFilesByContentHashes(db, hashes),
      query: (opts) => ops.queryFiles(db, opts),
      queryCount: (opts) => ops.queryFileCount(db, opts),
      queryStats: (opts) => ops.queryFileStats(db, opts),
      queryLibrary: (opts) => ops.queryLibraryFiles(db, opts),
      create: async (record, localObject, opts) => {
        if (localObject) {
          await ops.createFileWithLocalObject(db, withNormalizedName(record), localObject, {
            directoryId: opts?.directoryId,
          })
        } else {
          await ops.insertFile(db, withNormalizedName(record), {
            skipCurrentRecalc: opts?.skipCurrentRecalc,
            directoryId: opts?.directoryId,
          })
        }
        if (!opts?.skipInvalidation) {
          invalidateLibrary()
        }
      },
      createMany: async (records, opts) => {
        await ops.insertManyFiles(db, records.map(withNormalizedName), {
          conflictClause: opts?.conflictClause,
          skipCurrentRecalc: opts?.skipCurrentRecalc,
          directoryId: opts?.directoryId,
        })
        if (records.length > 0 && !opts?.skipCurrentRecalc) {
          invalidateLibrary()
        }
      },
      upsertMany: async (records, opts) => {
        await ops.upsertManyFiles(db, records.map(withNormalizedName), {
          skipCurrentRecalc: opts?.skipCurrentRecalc,
          directoryIdByFileId: opts?.directoryIdByFileId,
        })
        // A trash synced from another device takes the file off this device's
        // links in the same write. Left to the next link pass, a restore here
        // before that pass would keep the file shared.
        const trashed = records.filter((r) => r.trashedAt != null).map((r) => r.id)
        if (trashed.length > 0) {
          await ops.takeTrashedFilesOffLinks(db, trashed)
          caches.shareLinks.invalidateAll()
        }
        if (records.length > 0 && !opts?.skipCurrentRecalc) {
          invalidateLibrary()
        }
      },
      getRowsByIds: (ids) => ops.queryFilesByIds(db, ids),
      getRowsByObjectIds: (objectIds, indexerURL) =>
        ops.queryFilesByObjectIds(db, objectIds, indexerURL),
      getDirectoryIdsForFiles: (fileIds) => ops.queryDirectoryIdsForFiles(db, fileIds),
      tombstone: async (fileIds, opts) => {
        await ops.tombstoneFiles(db, fileIds, Date.now(), {
          setNeedsSyncUp: opts?.setNeedsSyncUp,
        })
        if (!opts?.skipInvalidation) {
          invalidateLibrary()
        }
      },
      update: async (update, opts) => {
        await ops.updateFile(db, withNormalizedName(update), {
          updatedAt: opts.updatedAt,
          skipCurrentRecalc: opts?.skipCurrentRecalc,
        })
        if (!opts?.skipInvalidation) {
          caches.fileById.invalidate(update.id)
          caches.libraryVersion.invalidate()
        }
      },
      updateMany: async (updates, opts) => {
        await ops.updateManyFiles(db, updates.map(withNormalizedName), {
          updatedAt: opts.updatedAt,
          skipCurrentRecalc: opts?.skipCurrentRecalc,
        })
        if (updates.length > 0) {
          for (const u of updates) {
            caches.fileById.invalidate(u.id)
          }
          caches.libraryVersion.invalidate()
        }
      },
      updateWithLocalObject: async (update, localObject, opts) => {
        await ops.updateFileWithLocalObject(db, update, localObject, opts)
        if (!opts?.skipInvalidation) {
          caches.fileById.invalidate(update.id)
          await caches.library.invalidateAll()
          caches.libraryVersion.invalidate()
        }
      },
      delete: async (id, opts) => {
        await ops.deleteFileById(db, id)
        if (!opts?.skipInvalidation) {
          invalidateLibrary()
        }
      },
      deleteMany: async (ids) => {
        await ops.deleteManyFilesByIds(db, ids)
        if (ids.length > 0) {
          invalidateLibrary()
        }
      },
      deleteAll: async () => {
        await ops.deleteAllFiles(db)
      },
      deleteWithThumbnails: async (id) => {
        await ops.deleteFileAndThumbnails(db, id)
        invalidateLibrary()
      },
      deleteManyWithThumbnails: async (ids) => {
        await ops.deleteFilesAndThumbnails(db, ids)
        invalidateLibrary()
      },
      recalculateCurrent: (fileIds) => ops.recalculateCurrentForFileIds(db, fileIds),
      recalculateCurrentForGroups: (groups) => ops.recalculateCurrentForGroups(db, groups),
      queryNameDirGroups: (fileIds) => ops.queryNameDirGroups(db, fileIds),
      recordAddedElsewhere: (fileIds) => ops.recordAddedElsewhere(db, fileIds),
      applyPathChanges: (fileIds) => ops.applyPathChangesToArrivals(db, fileIds),
      recordFolderRestoresOfTrashed: (arriving) => ops.recordFolderRestoresOfTrashed(db, arriving),
      recordFolderDeletesRetrashed: (arriving) => ops.recordFolderDeletesRetrashed(db, arriving),
      deleteLost: async (indexerURL) => {
        const count = await ops.deleteLostFilesAndThumbnails(db, indexerURL)
        if (count > 0) {
          invalidateLibrary()
        }
        return count
      },
      trash: async (ids) => {
        await ops.trashFilesAndThumbnails(db, ids)
        await dropUploads(ids)
        invalidateLibraryAndFolders()
        caches.shareLinks.invalidateAll()
      },
      restore: async (ids) => {
        await ops.restoreFilesAndThumbnails(db, ids)
        invalidateLibraryAndFolders()
      },
      getLostCount: (indexerURL) => ops.queryLostFileCount(db, indexerURL),
      getLostStats: (indexerURL) => ops.queryLostFileStats(db, indexerURL),
      getLost: (indexerURL) => ops.queryLostFiles(db, indexerURL),
      deleteIfUnsentOlderVersion: async (file) => {
        if (!(await ops.tombstoneUnsentOlderVersion(db, file.id))) return false
        // Its thumbnails leave the uploads store only now, so a version the
        // check keeps still uploads them.
        await dropUploads([file.id])
        caches.directories.invalidateAll()
        await removeTombstoned([file])
        return true
      },
      getUnuploadedCount: () => ops.queryUnuploadedFileCount(db),
      getUnuploadedBytes: () => ops.queryUnuploadedFileBytes(db),
      getUnuploaded: () => ops.queryUnuploadedFiles(db),
      getActiveSummaries: () => ops.queryActiveFileSummaries(db),
      getUploadedIds: (url) => ops.queryUploadedFileIds(db, url),
      autoPurge: () => ops.autoPurgeOldTrashedFiles(db),
      tombstoneWithThumbnails: async (ids) => {
        await ops.tombstoneFilesAndThumbnails(db, ids)
        invalidateLibraryAndFolders()
      },
      tombstoneWithThumbnailsAndCleanup: tombstoneAndCleanup,
      trashEntries: async (opts) => {
        const rows = await ops.queryTrashEntries(db, opts?.limit ?? 500, opts?.offset ?? 0)
        return rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          name: r.kind === 'folder' ? ops.directoryDisplayName(r.name) : r.name,
          type: r.type,
          size: r.size,
          folder: (r.kind === 'folder' ? ops.directoryParentPath(r.name) : r.location) || null,
          versions: r.versions,
          files: r.files,
          trashedAt: r.trashedAt,
          purgeAt: r.trashedAt + TRASH_AUTO_PURGE_AGE,
        }))
      },
      trashCount: () => ops.queryTrashEntryCount(db),
      recent: async (indexerURL, limit) => {
        const rows = await ops.queryRecentFiles(db, indexerURL, limit)
        return rows.map((r) => ({
          id: r.id,
          name: r.name,
          type: r.type,
          size: r.size,
          addedAt: r.addedAt,
          folder: r.directoryPath,
          uploaded: r.uploaded === 1,
          local: r.local === 1,
          lost: !!r.lostReason,
          updated: r.updated === 1,
        }))
      },
      restoreTrashEntries: async (entryIds) => {
        const restored = await ops.restoreTrashEntries(db, entryIds)
        if (restored.length > 0) invalidateLibraryAndFolders()
        return restored
      },
      restoreTrashedVersion: async (stackId, hash) => {
        const restored = await ops.restoreTrashedVersion(db, stackId, hash)
        if (restored) invalidateLibraryAndFolders()
        return restored
      },
      deleteTrashEntries: async (entryIds) => {
        const files = await ops.tombstoneTrashEntries(db, entryIds)
        await removeTombstoned(files)
        // An entry's id is one of its files, so it is in the list when the
        // entry was still in the trash.
        const deleted = new Set(files.map((f) => f.id))
        return entryIds.filter((id) => deleted.has(id))
      },
      emptyTrash: async () => {
        const entries = await ops.queryTrashEntryCount(db)
        await removeTombstoned(await ops.tombstoneTrash(db))
        return entries
      },
      trashOlderVersions: async (indexerURL) => {
        let count = 0
        // Each batch commits on its own, so a batch failing after others
        // committed still leaves their files trashed, and they leave the
        // uploads store and the caches here before the error goes on.
        try {
          await ops.trashOlderVersions(db, indexerURL, Date.now(), async (ids) => {
            count += ids.length
            await dropUploads(ids)
          })
        } finally {
          if (count > 0) {
            invalidateLibraryAndFolders()
            caches.shareLinks.invalidateAll()
          }
        }
        return count
      },
      autoPurgeWithCleanup: async () => {
        const total = await ops.autoPurgeOldTrashedFiles(db, async (batchIds) => {
          const files = await ops.readFilesByIds(db, batchIds)
          if (files.length === 0) return
          uploads.removeMany(batchIds)
          const thumbs = await ops.queryThumbnailFileInfoByFileIds(db, batchIds)
          await Promise.all([...files, ...thumbs].map((f) => fsNamespace.removeFile(f)))
        })
        if (total > 0) invalidateLibrary()
      },
      getVersionHistory: async (name, directoryId) => {
        const rows = await ops.queryFileVersions(db, normalizeName(name), directoryId)
        return rows.map((r) => ops.transformRow(r))
      },
      stampShellSave: (name, directoryId, save) =>
        ops.stampShellSave(db, { name: normalizeName(name), directoryId }, save),
      addVersion: async (replacesId, version) => {
        const outcome = await ops.insertNextVersion(db, replacesId, version)
        if (outcome === 'added') invalidateLibrary()
        return outcome
      },
      renameFile: async (id, newName) => {
        const renamed = await forStack(id, (tx, stack) =>
          ops.relocateAllFileVersions(tx, stack.name, stack.directoryId, {
            name: normalizeName(newName),
            directoryId: stack.directoryId,
          }),
        )
        if (renamed.length === 0) return
        for (const renamedId of renamed) caches.fileById.invalidate(renamedId)
        invalidateLibrary()
      },
      applyProviderBatch: async (batch) => {
        // Each name in a path as the library stores names.
        const path = (p: string | null) => p && p.split('/').map(normalizeName).join('/')
        const applied = await ops.applyProviderBatch(db, {
          files: batch.files.map((f) => ({ ...f, to: path(f.to) })),
          folders: batch.folders.map((f) => ({
            ...f,
            from: path(f.from) as string,
            to: path(f.to),
          })),
        })
        await dropUploads(applied.trashed)
        await Promise.all(applied.failedImports.map((f) => removeFile(f)))
        invalidateLibraryAndFolders()
        caches.shareLinks.invalidateAll()
        // A folder entry can fail the imports into a deleted folder or move a merged folder's.
        if (batch.folders.length > 0) invalidateImports()
        return applied
      },
      moveFile: async (id, dirId) => {
        const moved = await forStack(id, (tx, stack) =>
          ops.relocateAllFileVersions(tx, stack.name, stack.directoryId, {
            name: stack.name,
            directoryId: dirId,
          }),
        )
        if (moved.length === 0) return
        caches.directories.invalidateAll()
        invalidateLibrary()
      },
      moveFiles: async (fileIds, dirId) => {
        await ops.moveFilesAllVersions(db, fileIds, dirId)
        caches.directories.invalidateAll()
        invalidateLibrary()
      },
      trashFile: async (id, opts) => {
        const ids = await forStack(id, (tx, stack) =>
          ops.trashAllFileVersions(tx, stack.name, stack.directoryId, opts),
        )
        if (ids.length === 0) return
        await dropUploads(ids)
        invalidateLibraryAndFolders()
        caches.shareLinks.invalidateAll()
      },
      tombstoneFile: async (id) => {
        const ids = await forStack(id, (tx, stack) =>
          ops.tombstoneAllFileVersions(tx, stack.name, stack.directoryId),
        )
        if (ids.length === 0) return
        await dropUploads(ids)
        invalidateLibraryAndFolders()
      },
      trashAllVersions: async (name, directoryId) => {
        const ids = await ops.trashAllFileVersions(db, normalizeName(name), directoryId)
        if (ids.length > 0) {
          await dropUploads(ids)
          invalidateLibraryAndFolders()
        }
        return ids
      },
    },
    directories: {
      getAll: () => ops.queryAllDirectoriesWithCounts(db),
      count: () => ops.queryCountDirectories(db),
      getById: (id) => ops.queryDirectoryById(db, id),
      getByPath: (path) => ops.queryDirectoryByPath(db, normalizeName(path)),
      getPathForFile: (fileId) => ops.queryDirectoryPathForFile(db, fileId),
      getPathsForFiles: (fileIds) => ops.queryDirectoryPathsForFiles(db, fileIds),
      getChildren: (parentPath) =>
        ops.queryDirectoryChildren(db, parentPath === null ? null : normalizeName(parentPath)),
      create: async (name, parentPath) => {
        const dir = await ops.insertDirectory(
          db,
          normalizeName(name),
          parentPath === undefined ? undefined : normalizeName(parentPath),
        )
        caches.directories.invalidateAll()
        // The library version is the change signal clients relist on, and a
        // new folder alters what a listing returns as much as a deletion.
        caches.libraryVersion.invalidate()
        return dir
      },
      // Invalidated like `create`: `sia mkdir` and the import flows come
      // through here, and a folder that arrives without the library signal
      // stays invisible to an enumerated working set until an unrelated edit.
      getOrCreate: async (name, parentPath) => {
        const dir = await ops.getOrCreateDirectory(
          db,
          normalizeName(name),
          parentPath === undefined ? undefined : normalizeName(parentPath),
        )
        caches.directories.invalidateAll()
        caches.libraryVersion.invalidate()
        return dir
      },
      getOrCreateAtPath: async (path) => {
        const dir = await ops.getOrCreateDirectoryAtPath(db, normalizeName(path))
        caches.directories.invalidateAll()
        caches.libraryVersion.invalidate()
        return dir
      },
      delete: async (id) => {
        await ops.deleteDirectory(db, id)
        caches.directories.invalidateAll()
        caches.libraryVersion.invalidate()
      },
      deleteAndTrashFiles: async (id, opts) => {
        // Resolve in-flight imports targeting this directory to `failed` and
        // delete their staged bytes BEFORE the directory goes; otherwise the
        // scanner would try to finalize them into a now-deleted directory (FK
        // violation) and leak bytes.
        const failedImports = await ops.failImportFilesInDirectory(db, id, 'destination-deleted')
        await Promise.all(failedImports.map((f) => removeFile(f)))
        const trashed = await ops.deleteDirectoryAndTrashFiles(db, id, opts)
        await dropUploads(trashed)
        caches.directories.invalidateAll()
        caches.shareLinks.invalidateAll()
        await caches.library.invalidateAll()
        caches.libraryVersion.invalidate()
        if (failedImports.length > 0) invalidateImports()
        return trashed.length
      },
      deleteEmpty: async (directoryIds, opts) => {
        const count = await ops.deleteEmptyDirectories(db, directoryIds)
        if (count > 0 && !opts?.skipInvalidation) {
          caches.directories.invalidateAll()
          caches.libraryVersion.invalidate()
        }
        return count
      },
      rename: async (id, name) => {
        const dir = await ops.renameDirectory(db, id, normalizeName(name))
        caches.directories.invalidateAll()
        caches.libraryVersion.invalidate()
        return dir
      },
      moveDirectory: async (directoryId, newParentPath) => {
        await ops.moveDirectory(
          db,
          directoryId,
          newParentPath === null || newParentPath === undefined
            ? newParentPath
            : normalizeName(newParentPath),
        )
        caches.directories.invalidateAll()
        caches.libraryVersion.invalidate()
      },
      moveFile: async (fileId, dirId) => {
        await ops.moveFileToDirectory(db, fileId, dirId)
        caches.directories.invalidateAll()
        caches.directories.invalidate(`file/${fileId}`)
        caches.libraryVersion.invalidate()
      },
      countFilesWithDirectories: (fileIds) => ops.queryCountFilesWithDirectories(db, fileIds),
      syncFromMetadata: async (fileId, dirPath, opts) => {
        if (dirPath === undefined) return
        await ops.syncDirectoryFromMetadata(db, fileId, normalizeName(dirPath), {
          skipCurrentRecalc: opts?.skipCurrentRecalc,
        })
        if (!opts?.skipInvalidation) {
          caches.directories.invalidateAll()
          caches.directories.invalidate(`file/${fileId}`)
          caches.libraryVersion.invalidate()
        }
      },
      ensureAtPaths: async (paths, opts) => {
        const map = await ops.ensureDirectoriesAtPaths(db, paths)
        // A caller inside a transaction skips this: notifying subscribers before
        // commit would surface rows that a rollback then removes. It invalidates
        // after commit instead.
        if (!opts?.skipInvalidation) {
          caches.directories.invalidateAll()
          caches.libraryVersion.invalidate()
        }
        return map
      },
      syncManyFromMetadata: async (entries, opts) => {
        const oldGroups = await ops.syncManyDirectoriesFromMetadata(db, entries)
        if (!opts?.skipInvalidation) {
          caches.directories.invalidateAll()
          caches.libraryVersion.invalidate()
        }
        return oldGroups
      },
    },
    thumbnails: {
      allowedTypes: adapters?.thumbnail?.thumbnailableTypes ?? [],
      getForFile: (fileId) => ops.queryThumbnailsByFileId(db, fileId),
      getBest: (fileId, requiredSize) => ops.queryBestThumbnailByFileId(db, fileId, requiredSize),
      getByFileIdAndSize: (fileId, size) => ops.queryThumbnailByFileIdAndSize(db, fileId, size),
      getInfoForFiles: (fileIds) => ops.queryThumbnailFileInfoByFileIds(db, fileIds),
      getSizesForFile: (fileId) => ops.queryThumbnailSizesForFileId(db, fileId),
      getSizesForFiles: (fileIds) => ops.queryThumbnailSizesForFileIds(db, fileIds),
      createForLiveFile: async (record) => {
        const created = await ops.insertThumbnailForLiveFile(db, withNormalizedName(record))
        if (created) invalidateLibrary()
        return created
      },
      existsForFileAndSize: (fileId, size) =>
        ops.queryThumbnailExistsForFileIdAndSize(db, fileId, size),
      queryCandidatePage: (pageSize, cursor, allowedTypes) =>
        ops.queryThumbnailCandidatePage(db, pageSize, cursor, allowedTypes),
      queryProgress: (allowedTypes) => ops.queryThumbnailScanProgress(db, allowedTypes),
      generate: (sourcePath, targetSize) => {
        if (!adapters?.thumbnail) throw new Error('Thumbnail adapter not configured')
        return adapters.thumbnail.generateImageThumbnail(sourcePath, targetSize)
      },
      generateBatch: (sourcePath, sizes) => {
        if (!adapters?.thumbnail) throw new Error('Thumbnail adapter not configured')
        return adapters.thumbnail.generateImageThumbnails(sourcePath, sizes)
      },
      generateVideo: (sourcePath, targetSize) => {
        if (!adapters?.thumbnail) throw new Error('Thumbnail adapter not configured')
        return adapters.thumbnail.generateVideoThumbnail(sourcePath, targetSize)
      },
    },
    localObjects: {
      getRefsForFile: (fileId) => ops.queryObjectRefsForFile(db, fileId),
      getRefsForFiles: (fileIds) => ops.queryObjectRefsForFiles(db, fileIds),
      getForFile: (fileId) => ops.queryObjectsForFile(db, fileId),
      upsert: async (object, opts) => {
        await ops.insertObject(db, object)
        if (!opts?.skipInvalidation) {
          await caches.library.invalidateAll()
          caches.libraryVersion.invalidate()
        }
      },
      delete: async (objectId, indexerURL, opts) => {
        await ops.deleteObject(db, objectId, indexerURL)
        if (!opts?.skipInvalidation) {
          await caches.library.invalidateAll()
          caches.libraryVersion.invalidate()
        }
      },
      deleteForFile: async (fileId, opts) => {
        await ops.deleteObjectsForFile(db, fileId)
        if (!opts?.skipInvalidation) {
          await caches.library.invalidateAll()
          caches.libraryVersion.invalidate()
        }
      },
      deleteManyForFiles: async (fileIds) => {
        if (fileIds.length === 0) return
        await ops.deleteManyObjectsForFiles(db, fileIds)
        await caches.library.invalidateAll()
        caches.libraryVersion.invalidate()
      },
      upsertMany: async (objects, opts) => {
        await ops.upsertManyObjects(db, objects, { setNeedsSyncUp: opts?.setNeedsSyncUp })
        if (!opts?.skipInvalidation) {
          await caches.library.invalidateAll()
          caches.libraryVersion.invalidate()
        }
      },
      countForFile: (fileId) => ops.countObjectsForFile(db, fileId),
      countForFileOnIndexer: (fileId, indexerURL) =>
        ops.countObjectsForFileOnIndexer(db, fileId, indexerURL),
      deleteManyByObjectIds: async (objectIds, indexerURL, opts) => {
        await ops.deleteManyObjectsByIds(db, objectIds, indexerURL)
        if (!opts?.skipInvalidation) {
          await caches.library.invalidateAll()
          caches.libraryVersion.invalidate()
        }
      },
      queryFilesWithNoObjects: (fileIds) => ops.queryFilesWithNoObjects(db, fileIds),
      getSyncUpBatch: (indexerURL, limit) => ops.querySyncUpObjects(db, indexerURL, limit),
      countSyncUp: (indexerURL) => ops.countSyncUpObjects(db, indexerURL),
      clearIfUnchanged: (objectId, indexerURL, expectedFileUpdatedAt) =>
        ops.clearObjectIfUnchanged(db, objectId, indexerURL, expectedFileUpdatedAt),
      clearMany: (indexerURL, objectIds) => ops.clearObjectsNeedsSyncUp(db, indexerURL, objectIds),
      markAllNeedsSyncUp: () => ops.markAllObjectsNeedsSyncUp(db),
    },
    fs: fsNamespace,
    mountCopies: {
      read: (stackId) => ops.readMountCopy(db, stackId),
      upsertWhole: (copy) => ops.upsertWholeMountCopy(db, copy),
      addRange: (range) => ops.addMountRange(db, range),
      delete: (stackIds, usedBefore) => ops.deleteMountCopies(db, stackIds, usedBefore),
      deleteAll: () => ops.deleteAllMountCopies(db),
      touch: (stackIds, usedAt) => ops.touchMountCopies(db, stackIds, usedAt),
      rekey: (fileId, stackId) => ops.rekeyMountCopy(db, fileId, stackId),
      onlyBytes: () => ops.queryMountOnlyBytes(db),
      wholeStackIds: () => ops.queryWholeMountStackIds(db),
      markWhole: (stackIds, usedAt) => ops.markMountCopiesWhole(db, stackIds, usedAt),
      staleStackIds: () => ops.queryStaleMountStackIds(db),
      candidates: (indexerURL, thresholdUsedAt, after, limit) =>
        ops.queryMountCandidates(db, indexerURL, thresholdUsedAt, after, limit),
      secondCopies: (indexerURL, opts) => ops.querySecondCopies(db, indexerURL, opts),
      stranded: (indexerURL, limit) => ops.queryStrandedInMount(db, indexerURL, limit),
    },
    library: {
      fileCount: () => ops.queryLibraryFileCount(db),
      mediaCount: () => ops.queryMediaFileCount(db),
      tagFileCount: (tagId) => ops.queryTagFileCount(db, tagId),
      directoryFileCount: (directoryId) => ops.queryDirectoryFileCount(db, directoryId),
      unfiledFileCount: () => ops.queryUnfiledFileCount(db),
      countWithFilters: (opts) => ops.queryFileCountWithFilters(db, opts),
      filePosition: (fileId, params) =>
        ops.queryFilePositionInSortedList(db, fileId, {
          ...params,
          sortBy: params.sortBy ?? 'DATE',
          sortDir: params.sortDir ?? 'DESC',
        }),
      sortedFileIds: (params, limit, offset) => ops.querySortedFileIds(db, params, limit, offset),
    },
    logs: {
      append: (entry) => ops.insertLog(logsDb, { ...entry, createdAt: Date.now() }),
      appendMany: (entries) =>
        ops.insertManyLogs(
          logsDb,
          entries.map((e) => ({ ...e, createdAt: Date.now() })),
        ),
      read: async (opts?: { logLevel?: string; logScopes?: string[]; limit?: number }) => {
        const rows = await ops.queryLogs(db, opts as Parameters<typeof ops.queryLogs>[1])
        return rows.map(parseLogRow)
      },
      readSinceId: (sinceId, limit) => ops.queryLogsSinceId(db, sinceId, limit),
      count: (opts?: { logLevel?: string; logScopes?: string[] }) =>
        ops.queryLogCount(db, opts as Parameters<typeof ops.queryLogCount>[1]),
      clear: () => ops.deleteAllLogs(db),
      rotate: (maxLogs) => ops.rotateLogs(db, maxLogs),
      availableScopes: () => ops.queryAvailableLogScopes(db),
    },
    stats: {
      uploadStats: (indexerURL) => ops.queryUploadStats(db, indexerURL),
    },
  }
}
