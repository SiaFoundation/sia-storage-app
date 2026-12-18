/*
 * The surface an OS storage-provider shell drives: describe one file or
 * folder, list a folder a page at a time, say what changed since an anchor,
 * and land what the user did in the folder back in the library.
 *
 * A shell (a macOS File Provider extension, a Windows sync root, a FUSE mount)
 * has no database and caches nothing. It turns each OS callback into one call
 * here and renders the result, so every translation between the library's
 * model and the flat item the OS understands is decided in this file: which
 * row an identifier names, what a folder holds, and the transfer flags a file
 * browser draws as badges.
 *
 * It reads through the other namespaces and its own queries. The only state
 * it keeps is the list of thumbnails to retry, in key-value storage.
 */
import { logger } from '@siastorage/logger'
import type { DatabaseAdapter } from '../../adapters/db'
import type { SdkAdapter } from '../../adapters/sdk'
import * as ops from '../../db/operations'
import { UNFILED_DIRECTORY_ID } from '../../db/operations'
import type { Directory, ProviderChangeRow } from '../../db/operations'
import { uniqueId } from '../../lib/uniqueId'
import { bytesToBase64 } from '../../lib/base64'
import { getErrorMessage } from '../../lib/errors'
import { normalizeName } from '../../lib/names'
import type { FsIOAdapter } from '../../services/fsFileUri'
import {
  directoryProviderId,
  parseDirectoryProviderId,
  WORKING_SET_ID,
  type ProviderChanges,
  type ProviderItem,
  type ProviderPage,
} from '../../types/provider'
import type { FileRecord, ThumbSize } from '../../types/files'
import type { AppService, AppServiceInternal } from '../service'
import type { TransferMemoryBudget } from '../../services/transferMemoryBudget'
import type { LocalCopyLock } from '../../services/localCopyLock'
import type { MountHint } from '../../services/mountSync'
import type { DownloadObjectAdapter } from './downloads'
import { ANCHOR_START, formatAnchor, parseAnchor, type ProviderAnchor } from '../providerAnchor'
import { MAX_INLINE_THUMBNAIL_BYTES, type ThumbnailBytes } from './thumbnailBytes'

/** Rows per page. */
const MAX_PAGE_SIZE = 500
/** Marks a working set cursor as still working through folders. */
const FOLDER_CURSOR = 'dirs:'
/**
 * The one thumbnail size served. macOS asks for the same size, larger than
 * any the library keeps, from every Finder view and from Quick Look, so the
 * request says nothing about where the image will be drawn.
 */
const PROVIDER_THUMB_SIZE: ThumbSize = 512
/**
 * The wait before a failed thumbnail's first retry, doubling after each
 * failure up to `MAX_THUMBNAIL_RETRY_BACKOFF_MS`. A thumbnail is retried for
 * as long as its file's version is current and cloud-only, because one can
 * sync hours late, from a phone that was asleep, and a file that never gets
 * one, such as a video from a device that cannot make one, costs one lookup
 * an hour.
 */
const THUMBNAIL_RETRY_BACKOFF_MS = 30_000
const MAX_THUMBNAIL_RETRY_BACKOFF_MS = 60 * 60_000
/**
 * Retry downloads in flight at once. The background download queue drops its
 * oldest waiting entry once it holds `MAX_BACKGROUND_DOWNLOADS_QUEUED`, so
 * starting every retry together would drop most of a long list each pass.
 */
const THUMBNAIL_RETRY_CONCURRENCY = 4
/**
 * How long `thumbnail` holds Finder's request for a recently changed file
 * whose thumbnail has not synced yet. The device that made the version
 * uploads its thumbnail just after the file, and answering an error first
 * leaves the plain icon up until the retry lands it.
 */
const THUMBNAIL_WAIT_MS = 15_000
const THUMBNAIL_POLL_MS = 500
/**
 * Only a version changed this recently is waited for. An older file without
 * a thumbnail, such as a video added from a device that cannot make one,
 * would otherwise hold every request for it for the whole wait.
 */
const RECENT_VERSION_MS = 5 * 60_000
/**
 * Part of every anchor and every file's metadata version. The system keeps
 * the fields of an item it has listed until it lists the item again with a
 * new version. Changing this expires every anchor, so the system lists the
 * library again, and gives every file a new version, so it takes the fields.
 * `2` added the evicting capability to files, after macOS's `evictItem`
 * refused items the system had listed without it.
 */
const ITEM_FORMAT = '2'
/** Key-value storage key holding the thumbnails waiting for a retry. */
const THUMBNAIL_RETRIES_KEY = 'providerThumbnailRetries'

export type ProviderNamespaceDeps = {
  getService: () => AppService
  db: DatabaseAdapter
  withTransaction: AppServiceInternal['withTransaction']
  fsIO: FsIOAdapter
  /**
   * Absolute directory both this process and the OS shell can reach. Every
   * handoff path is checked against it, so a shell can only ever name a file
   * inside the area the host chose for it. Absent means no shell is attached
   * and every handoff call fails closed.
   */
  handoffDir?: string
  /** Lowered by tests, which cannot afford to write a full page of rows. */
  maxPageSize?: number
  /** Lowered by tests, which cannot afford to wait out a missing thumbnail. */
  thumbnailWaitMs?: number
  /** Zero in tests, so every `retryThumbnails` pass retries every thumbnail. */
  thumbnailRetryBackoffMs?: number
  getSdk: () => SdkAdapter | null
  downloadObject: DownloadObjectAdapter
  transferBudget: TransferMemoryBudget
  localCopyLock: LocalCopyLock
  /** The integration's notice that the mount's files changed, read by the daemon's scheduler. */
  mountHint: MountHint
  thumbnailBytes: ThumbnailBytes
}

/** Transfer flags for a batch of files, resolved in one pass over the library. */
type TransferFlags = {
  uploaded: Set<string>
  /** Files whose 512px thumbnail is on this device. */
  thumbnailLocal: Set<string>
  uploading: Map<string, number>
  downloading: Map<string, number>
}

export function buildProviderNamespace(deps: ProviderNamespaceDeps): AppService['provider'] {
  const { getService, db, withTransaction, fsIO, handoffDir, getSdk, downloadObject } = deps
  const pageSize = deps.maxPageSize ?? MAX_PAGE_SIZE

  /**
   * Resolves a folder id to the directory path the library indexes by.
   *
   * Three answers, because the caller has to tell them apart: a path, `null`
   * for the mount root which has no directory row, and `undefined` for an id
   * naming a directory that is not there.
   */
  async function folderPath(folderId: string | null): Promise<string | null | undefined> {
    if (folderId === null) return null
    const directoryId = parseDirectoryProviderId(folderId)
    if (directoryId === null) return undefined
    const dir = await getService().directories.getById(directoryId)
    return dir ? dir.path : undefined
  }

  /**
   * The directory row a shell folder id names, or null for the root. A file is
   * filed by this id rather than by the folder's path, which a rename synced
   * down between the lookup and the write would leave naming nothing, and the
   * file would then land at the root. A folder deleted in that gap fails the
   * write on the files.directoryId foreign key instead.
   */
  async function folderRowId(folderId: string | null): Promise<string | null> {
    if (folderId === null) return null
    const directoryId = parseDirectoryProviderId(folderId)
    if (directoryId === null || !(await getService().directories.getById(directoryId))) {
      throw new Error('No directory with that id')
    }
    return directoryId
  }

  /**
   * Reads the flags a file browser draws as cloud badges for a set of files.
   *
   * Object presence is one batched query rather than one per file: a folder of
   * a few thousand items would otherwise issue a few thousand round trips on
   * every enumeration. In-flight state comes from the upload and download
   * managers' in-memory maps, which cost nothing to read.
   *
   * Uploaded means an object on the current indexer. The OS evicts only items
   * reporting uploaded, and the uploader works from local copies, so an object
   * left on a previous indexer must not count.
   */
  async function transferFlags(fileIds: string[]): Promise<TransferFlags> {
    const service = getService()
    const uploads = service.uploads.getState()
    const downloads = service.downloads.getState()

    const uploading = new Map<string, number>()
    for (const id of fileIds) {
      const entry = uploads.uploads[id]
      if (entry && entry.status !== 'done' && entry.status !== 'error') {
        uploading.set(id, entry.progress ?? 0)
      }
    }

    const downloading = new Map<string, number>()
    for (const id of fileIds) {
      const entry = downloads.downloads[id]
      if (entry && entry.status !== 'done' && entry.status !== 'error') {
        downloading.set(id, entry.progress ?? 0)
      }
    }

    const [refs, indexerURL, thumbnailLocal] = await Promise.all([
      service.localObjects.getRefsForFiles(fileIds),
      service.settings.getIndexerURL(),
      ops.queryFileIdsWithLocalThumbnail(db, fileIds, PROVIDER_THUMB_SIZE),
    ])
    return {
      uploaded: new Set(
        fileIds.filter((id) => refs[id]?.some((ref) => ref.indexerURL === indexerURL) ?? false),
      ),
      thumbnailLocal,
      uploading,
      downloading,
    }
  }

  function fileToItem(
    row: ProviderChangeRow,
    parentId: string | null,
    flags: TransferFlags,
  ): ProviderItem {
    const uploading = flags.uploading.get(row.id)
    const downloading = flags.downloading.get(row.id)
    const uploaded = flags.uploaded.has(row.id)
    const downloaded = (row.onDevice ?? 0) === 1
    // Finder forgets a thumbnail it failed to get only when the file's
    // modification date changes: a new metadata version alone does not make
    // it ask again. A cloud-only file whose 512px thumbnail is on this device
    // reports its date one second later, which flips once, when the thumbnail
    // lands, and the fs trigger re-reports the file then. A whole second,
    // because the date is compared to the second, so a smaller nudge moves it
    // only when it happens to cross one. A file whose bytes are on this
    // device, in the cache or whole in the mount, never carries it, so
    // downloading a file does not move its date.
    const thumbnailNudge = !downloaded && flags.thumbnailLocal.has(row.id) ? 1000 : 0
    return {
      // The file's stackId, not the row id: a save or another device's version
      // is a new row, and the item the OS holds must survive it.
      id: row.stackId,
      parentId,
      name: row.name,
      kind: 'file',
      mimeType: row.type,
      size: row.size,
      createdAt: row.createdAt,
      modifiedAt: row.updatedAt + thumbnailNudge,
      // The content hash is the only value that moves exactly when the bytes
      // do; updatedAt also moves on a rename, which would make the OS discard
      // a cached copy it could have kept.
      contentVersion: row.hash,
      // Composed from the fields it tracks rather than from updatedAt alone.
      // The edit clock has millisecond resolution, so a rename landing in the
      // same millisecond as the previous write leaves it unchanged and the OS
      // keeps showing the old name indefinitely.
      // The upload flag is in it because the OS redraws the badge only for a
      // new metadata version, and the thumbnail nudge for the same reason.
      metadataVersion: [
        row.updatedAt,
        row.name,
        row.size,
        row.type,
        parentId ?? '',
        +uploaded,
        thumbnailNudge,
        ITEM_FORMAT,
      ].join(':'),
      uploaded,
      // The uploader saves the object, which re-reports the file, and removes
      // the upload entry SAVE_REMOVAL_DELAY_MS later. Removing it re-reports
      // nothing, so an entry read in that gap would leave the OS showing an
      // upload in progress.
      uploading: uploading !== undefined && !uploaded,
      downloaded,
      downloading: downloading !== undefined,
      progress: uploading ?? downloading ?? 0,
    }
  }

  function directoryToItem(dir: Directory, parentId: string | null): ProviderItem {
    return {
      id: directoryProviderId(dir.id),
      parentId,
      name: dir.name,
      kind: 'dir',
      mimeType: '',
      size: 0,
      createdAt: dir.createdAt,
      modifiedAt: dir.createdAt,
      contentVersion: dir.id,
      // Stable across ancestor renames: a descendant's name and parent id do
      // not change when a folder above it moves, so redelivering it is a
      // no-op at the OS instead of a metadata re-apply per row.
      metadataVersion: JSON.stringify([dir.name, parentId ?? '']),
      // A folder is never a transfer, so it carries no badge.
      uploaded: true,
      uploading: false,
      downloaded: true,
      downloading: false,
      progress: 0,
    }
  }

  async function itemsForFiles<T extends ProviderChangeRow>(
    rows: T[],
    parentIdFor: (row: T) => string | null,
  ): Promise<ProviderItem[]> {
    if (rows.length === 0) return []
    const flags = await transferFlags(rows.map((r) => r.id))
    return rows.map((row) => fileToItem(row, parentIdFor(row), flags))
  }

  /**
   * Settles file ids the feed saw leave a row or a folder. An id a visible
   * file still carries, usually a superseded version's passed on to its
   * replacement, is delivered as that file wherever it now sits. Only an id
   * nothing carries is a deletion.
   */
  async function resolveGoneFiles(
    stackIds: (string | undefined)[],
    delivered: ProviderChangeRow[],
  ): Promise<{ rows: ProviderChangeRow[]; deletedIds: string[] }> {
    const skip = new Set(delivered.map((r) => r.stackId))
    const pending = [...new Set(stackIds)].filter((id): id is string => !!id && !skip.has(id))
    const carried = new Map<string, ProviderChangeRow>()
    for (const row of await ops.queryProviderRowsByStackIds(db, pending)) {
      const held = carried.get(row.stackId)
      const newer =
        !held ||
        row.updatedAt > held.updatedAt ||
        (row.updatedAt === held.updatedAt && row.id > held.id)
      if (newer) carried.set(row.stackId, row)
    }
    return { rows: [...carried.values()], deletedIds: pending.filter((id) => !carried.has(id)) }
  }

  async function currentRow(id: string): Promise<ProviderChangeRow> {
    const row = await ops.queryProviderItem(db, id)
    if (!row) throw new Error(`No file with id ${id}`)
    return row
  }

  /**
   * The item for this exact version, even once a newer one from another device
   * is current: its content version names the bytes this call handled.
   */
  async function versionItem(rowId: string): Promise<ProviderItem | null> {
    const row = await ops.queryProviderRow(db, rowId)
    if (!row) return null
    const [built] = await itemsForFiles([row], parentOf)
    return built
  }

  /** The item a row belongs to after a change that may have merged its stack into another. */
  async function itemForRow(rowId: string): Promise<ProviderItem | null> {
    const stackId = await ops.queryStackIdForRow(db, rowId)
    return stackId === null ? null : item(stackId)
  }

  /**
   * The parent a row belongs to now, which is not always the folder that was
   * asked about: a change feed can span folders, and a file that moved between
   * two of them is reported carrying its new parent.
   */
  function parentOf(row: { directoryId: string | null }): string | null {
    return row.directoryId ? directoryProviderId(row.directoryId) : null
  }

  /** The directory row id for a path, or null when the path names nothing. */
  async function dirIdFor(path: string): Promise<string | null> {
    const dir = await getService().directories.getByPath(path)
    return dir ? dir.id : null
  }

  /**
   * This database's feed epoch, immutable for its lifetime, with
   * `ITEM_FORMAT` after it, which every anchor carries.
   */
  let feedEpoch: string | null = null
  async function epoch(): Promise<string> {
    if (feedEpoch === null) feedEpoch = `${(await ops.queryFeedMeta(db)).epoch}.${ITEM_FORMAT}`
    return feedEpoch
  }

  /**
   * Ids are base36, and '~' sorts above every one of them, so a cursor of
   * (seq, PAST_ALL_IDS) means "past everything at this sequence". Minted
   * anchors use it: (seq, '') would sit before the ids written at the
   * captured high-water and re-deliver the newest rows on every first delta.
   */
  const PAST_ALL_IDS = '~'

  /**
   * The working-set folder listing's cursor: the last path served, hex
   * encoded because paths may contain the delimiter (hex rather than
   * base64 keeps this file free of Node's Buffer, which mobile bundles),
   * plus the feed position captured on the first page. The final file page
   * returns that position as the delta anchor, so the shell's first change
   * request covers everything that happened during the listing;
   * near-boundary duplicates are the safe direction, and the delta drain
   * is what heals mid-listing mutations.
   */
  function encodePath(path: string): string {
    return Array.from(new TextEncoder().encode(path), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
  }

  function decodePath(hex: string): string | null {
    if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) return null
    const bytes = new Uint8Array(hex.length / 2)
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    }
    return new TextDecoder().decode(bytes)
  }

  function parseFolderCursor(
    cursor: string | undefined,
  ): { afterPath: string; startSeq: number } | null {
    if (cursor === undefined) return { afterPath: '', startSeq: -1 }
    if (!cursor.startsWith(FOLDER_CURSOR)) return null
    const [encoded, seq] = cursor.slice(FOLDER_CURSOR.length).split(':')
    if (encoded === undefined || seq === undefined || !/^\d+$/.test(seq)) return null
    const startSeq = Number.parseInt(seq, 10)
    if (!Number.isSafeInteger(startSeq)) return null
    const afterPath = decodePath(encoded)
    if (afterPath === null) return null
    return { afterPath, startSeq }
  }

  /**
   * One page of the library's folders, in path order: a strict prefix sorts
   * before its extensions, so every parent is served before its own
   * descendants, which the OS needs because it may drop a child whose
   * parent it has not met.
   */
  async function listWorkingSetFolders(afterPath: string, startSeq: number): Promise<ProviderPage> {
    const started = startSeq >= 0 ? startSeq : (await ops.queryFeedMeta(db)).seq
    const directories = await ops.queryDirectoriesAfterPath(db, afterPath, pageSize)
    const items = directories.map((dir) =>
      directoryToItem(dir, dir.parentId ? directoryProviderId(dir.parentId) : null),
    )

    const last = directories[directories.length - 1]
    const cursor =
      directories.length === pageSize && last
        ? `${FOLDER_CURSOR}${encodePath(last.path)}:${started}`
        : await fileCursor(ANCHOR_START, started)
    return { items, cursor }
  }

  /**
   * The file phase's cursor: the anchor's fourth segment carries the
   * listing's start position. The delta paths never read the segment, so
   * only this listing consumes it.
   */
  async function fileCursor(
    position: { feedSeq: number; id: string },
    startSeq: number,
  ): Promise<string> {
    return formatAnchor(await epoch(), position, String(startSeq))
  }

  function expiredResponse(e: string): ProviderChanges {
    return {
      items: [],
      deletedIds: [],
      anchor: formatAnchor(e, ANCHOR_START),
      hasMore: false,
      expired: true,
    }
  }

  /**
   * Every folder at once: the whole library's deltas on one anchor, the
   * backbone the OS polls without any folder open. Folders ride the same
   * feed as files: created and renamed rows past the cursor become items,
   * and destructions come from the ledger, because the dead row itself is
   * gone.
   */
  async function workingSetChanges(
    e: string,
    since: ProviderAnchor,
    highWater: number,
  ): Promise<ProviderChanges> {
    const [dirRows, deletions, filePage] = await Promise.all([
      ops.queryDirectoryChangesSince(db, since, pageSize),
      ops.queryDeletedDeparturesSince(db, since, pageSize),
      ops.queryProviderChanges(db, null, since, pageSize),
    ])
    // One ordered stream: every entry keyed (feedSeq, id), cut at the page
    // budget, cursor = the last key taken. Each source read the same lower
    // bound with the same limit, so nothing below the cut can be missing.
    // The reads issue in one synchronous tick; an await between them would
    // let a write commit under an already-read source and above the cut.
    // Ledger ids are stack ids and file row ids are row ids, each what its
    // own source's cursor predicate compares.
    type Kind = 'dir' | 'deletedDir' | 'deletedFile' | 'removedFile' | 'file'
    const entries: { feedSeq: number; id: string; kind: Kind }[] = [
      ...dirRows.map((r) => ({ feedSeq: r.feedSeq, id: r.id, kind: 'dir' as Kind })),
      ...deletions.map((r) => ({
        feedSeq: r.feedSeq,
        id: r.id,
        kind: (r.kind === 'dir' ? 'deletedDir' : 'deletedFile') as Kind,
      })),
      ...filePage.changed.map((r) => ({ feedSeq: r.feedSeq, id: r.id, kind: 'file' as Kind })),
      ...filePage.removed.map((r) => ({
        feedSeq: r.feedSeq,
        id: r.id,
        kind: 'removedFile' as Kind,
      })),
    ]
    entries.sort((a, b) => a.feedSeq - b.feedSeq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const page = entries.slice(0, pageSize)
    const last = page[page.length - 1]

    const dirById = new Map(dirRows.map((r) => [r.id, r]))
    const fileById = new Map(filePage.changed.map((r) => [r.id, r]))
    const removedById = new Map(filePage.removed.map((r) => [r.id, r.stackId]))
    const pageDirs = page.flatMap((entry) => {
      const dir = entry.kind === 'dir' ? dirById.get(entry.id) : undefined
      return dir ? [dir] : []
    })

    const fileRows: typeof filePage.changed = []
    const deletedIds: string[] = []
    const goneFiles: (string | undefined)[] = []
    for (const entry of page) {
      if (entry.kind === 'deletedDir') deletedIds.push(directoryProviderId(entry.id))
      else if (entry.kind === 'deletedFile') goneFiles.push(entry.id)
      else if (entry.kind === 'removedFile') goneFiles.push(removedById.get(entry.id))
      else if (entry.kind === 'file') {
        const row = fileById.get(entry.id)
        if (row) fileRows.push(row)
      }
    }
    const gone = await resolveGoneFiles(goneFiles, fileRows)
    deletedIds.push(...gone.deletedIds)
    // Delivery order, not cursor order: folders first, parents before
    // their descendants by path, then files, because the OS may drop an
    // item whose parent it has not met. The cursor cut above is what
    // guarantees nothing is lost; this only arranges the page.
    pageDirs.sort((a, b) => (a.path < b.path ? -1 : 1))
    const dirItems = pageDirs.map((dir) =>
      directoryToItem(
        {
          id: dir.id,
          path: dir.path,
          name: ops.directoryDisplayName(dir.path),
          createdAt: dir.createdAt,
          parentId: dir.parentId,
        },
        dir.parentId ? directoryProviderId(dir.parentId) : null,
      ),
    )
    const items = [...dirItems, ...(await itemsForFiles([...fileRows, ...gone.rows], parentOf))]
    return {
      items,
      deletedIds,
      anchor: last
        ? formatAnchor(e, { feedSeq: last.feedSeq, id: last.id })
        : formatAnchor(e, { feedSeq: highWater, id: PAST_ALL_IDS }),
      hasMore: page.length === pageSize,
      expired: false,
    }
  }

  /** One folder's deltas, on the same cursor mechanics as the working set. */
  async function folderChanges(
    folderId: string | null,
    anchor: string,
    e: string,
    since: ProviderAnchor,
    highWater: number,
  ): Promise<ProviderChanges> {
    const empty = { items: [], deletedIds: [], anchor, hasMore: false, expired: false }
    const path = await folderPath(folderId)
    if (path === undefined) return empty

    // The root scope has three spellings, mapped once: child folders hang
    // off parentId NULL, files off the unfiled sentinel, and ledger rows
    // off '' (a NULL ledger key would never REPLACE-compact).
    let dirScope: string | null = null
    let fileScope: string = UNFILED_DIRECTORY_ID
    let departKey = ''
    if (path !== null) {
      const idFor = await dirIdFor(path)
      if (idFor === null) return empty
      dirScope = idFor
      fileScope = idFor
      departKey = idFor
    }

    const [childDirs, departures, filePage] = await Promise.all([
      ops.queryDirectoryChangesForParent(db, dirScope, since, pageSize),
      ops.queryDeparturesForParent(db, departKey, since, pageSize),
      ops.queryProviderChanges(db, fileScope, since, pageSize),
    ])
    // One ordered stream, cut and cursored exactly like the working set:
    // every source read the same lower bound with the same limit, so
    // nothing below the cut can be missing.
    type Kind = 'dir' | 'file' | 'removedFile' | 'departure'
    const entries: { feedSeq: number; id: string; kind: Kind }[] = [
      ...childDirs.map((r) => ({ feedSeq: r.feedSeq, id: r.id, kind: 'dir' as Kind })),
      ...filePage.changed.map((r) => ({ feedSeq: r.feedSeq, id: r.id, kind: 'file' as Kind })),
      ...filePage.removed.map((r) => ({
        feedSeq: r.feedSeq,
        id: r.id,
        kind: 'removedFile' as Kind,
      })),
      ...departures.map((r) => ({ feedSeq: r.feedSeq, id: r.id, kind: 'departure' as Kind })),
    ]
    entries.sort((a, b) => a.feedSeq - b.feedSeq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const page = entries.slice(0, pageSize)
    const last = page[page.length - 1]

    const dirById = new Map(childDirs.map((r) => [r.id, r]))
    const fileById = new Map(filePage.changed.map((r) => [r.id, r]))
    const departureById = new Map(departures.map((r) => [r.id, r]))
    const removedById = new Map(filePage.removed.map((r) => [r.id, r.stackId]))
    const pageDirs: typeof childDirs = []
    const fileRows: typeof filePage.changed = []
    const goneFiles: (string | undefined)[] = []
    const departedDirs: string[] = []
    for (const entry of page) {
      if (entry.kind === 'dir') {
        const dir = dirById.get(entry.id)
        if (dir) pageDirs.push(dir)
      } else if (entry.kind === 'file') {
        const row = fileById.get(entry.id)
        if (row) fileRows.push(row)
      } else if (entry.kind === 'removedFile') {
        goneFiles.push(removedById.get(entry.id))
      } else if (departureById.get(entry.id)?.kind === 'dir') {
        departedDirs.push(entry.id)
      } else {
        goneFiles.push(entry.id)
      }
    }

    // A departure never delivers from its own row. To the OS a removed id
    // is a domain-wide deletion, so an id that merely left this folder must
    // arrive as an updated item carrying its new parent, and only current
    // state can tell that from "moved away, then destroyed". An id that is
    // a live child again in this same page is already delivered above.
    const gone = await resolveGoneFiles(goneFiles, fileRows)
    const removedIds = new Set(gone.deletedIds)
    const liveDirs = new Set(pageDirs.map((d) => d.id))
    const movedDirs = departedDirs.filter((id) => !liveDirs.has(id))
    const dirStates = await ops.queryDirectoriesByIds(db, movedDirs)
    const dirStateById = new Map(dirStates.map((d) => [d.id, d]))
    const movedDirItems: ProviderItem[] = []
    for (const id of movedDirs) {
      const dir = dirStateById.get(id)
      if (dir) {
        movedDirItems.push(
          directoryToItem(dir, dir.parentId ? directoryProviderId(dir.parentId) : null),
        )
      } else {
        removedIds.add(directoryProviderId(id))
      }
    }

    const items = [
      ...pageDirs.map((dir) =>
        directoryToItem(
          {
            id: dir.id,
            path: dir.path,
            name: ops.directoryDisplayName(dir.path),
            createdAt: dir.createdAt,
            parentId: dir.parentId,
          },
          folderId,
        ),
      ),
      ...movedDirItems,
      ...(await itemsForFiles([...fileRows, ...gone.rows], parentOf)),
    ]
    return {
      items,
      deletedIds: [...removedIds],
      anchor: last
        ? formatAnchor(e, { feedSeq: last.feedSeq, id: last.id })
        : formatAnchor(e, { feedSeq: highWater, id: PAST_ALL_IDS }),
      hasMore: page.length === pageSize,
      expired: false,
    }
  }

  /**
   * Rejects any handoff path outside the directory the host nominated.
   *
   * The shell is a different trust domain, so an unchecked path would name any
   * file the daemon can reach. `..` resolves before comparing and a separator
   * is required after the prefix, so a sibling name cannot pass. A path is text
   * here, so a planted symlink passes and is refused in the adapter, the only
   * place it is still distinguishable from what it points at.
   */
  function requireHandoffPath(candidate: string): string {
    if (!handoffDir) {
      throw new Error('No handoff directory is configured; this host cannot exchange files by path')
    }
    const resolved = normalizePath(candidate)
    const root = normalizePath(handoffDir)
    const [path, under] = [comparable(resolved), comparable(root)]
    if (path !== under && !path.startsWith(`${under}/`)) {
      throw new Error(`Handoff path is outside ${root}`)
    }
    return resolved
  }

  function requireExport(): NonNullable<FsIOAdapter['exportTo']> {
    if (!fsIO.exportTo) {
      throw new Error('This host cannot place file bytes at a path')
    }
    return fsIO.exportTo
  }

  /** Resolves a file's bytes into managed storage, downloading them if absent. */
  /**
   * Copies a file's local copy to `dest`, downloading it first when it is not
   * on this device.
   *
   * The completeness check and the export run under the file's local-copy
   * lock, which cache eviction skips a held file for. Without it, a pass that
   * read this file as a candidate could remove the copy between the check and
   * the export, and the open in Finder would fail. A copy removed before the
   * lock is taken is downloaded again, once.
   */
  async function exportLocal(fileId: string, dest: string): Promise<number> {
    const service = getService()
    const file = await service.files.getById(fileId)
    if (!file) throw new Error(`No file with id ${fileId}`)
    const target = { id: file.id, type: file.type }
    for (let attempt = 0; attempt < 2; attempt++) {
      // Complete, not merely present: a download creates the file with its
      // first chunk, so existence alone serves a concurrent caller a partial.
      if ((await fsIO.size(file.id, file.type)).value !== file.size) {
        // At user priority. The background queue keeps only the newest
        // MAX_BACKGROUND_DOWNLOADS_QUEUED waiters and drops older ones, so Finder
        // opening a folder of files at once would lose its earliest opens.
        await service.downloads.downloadFile(fileId, 'user')
      }
      const bytes = await deps.localCopyLock.run(fileId, async () => {
        if ((await fsIO.size(file.id, file.type)).value !== file.size) return null
        // Records the read against the cache's eviction clock. A size check
        // alone leaves a file opened from Finder every day looking untouched.
        await service.fs.getFileUri(target, { recordUse: true })
        return requireExport()(target, dest)
      })
      if (bytes !== null) return bytes
    }
    const local = (await fsIO.size(file.id, file.type)).value
    throw new Error(`Local copy is ${local ?? 0} of ${file.size} bytes for ${fileId}`)
  }

  /**
   * Files Finder asked for a thumbnail of and got an error, keyed by provider
   * id: no thumbnail had synced, or its download failed. Each entry names the
   * version Finder asked about and when to retry it next. Finder does not ask
   * again until the thumbnail nudge in `fileToItem` moves the file's
   * modification date, so `retryThumbnails` downloads these later. Persisted,
   * because Finder keeps the failure across a daemon restart, and a list held
   * only in memory would leave those icons plain until each file changed.
   */
  type FailedThumbnail = { fileId: string; attempts: number; nextAt: number }
  let failedThumbnails: Promise<Map<string, FailedThumbnail>> | null = null
  let saveQueued = false
  let saving = Promise.resolve()
  const thumbnailWaitMs = deps.thumbnailWaitMs ?? THUMBNAIL_WAIT_MS
  const retryBackoffMs = deps.thumbnailRetryBackoffMs ?? THUMBNAIL_RETRY_BACKOFF_MS

  function loadFailedThumbnails(): Promise<Map<string, FailedThumbnail>> {
    failedThumbnails ??= getService()
      .storage.getItem(THUMBNAIL_RETRIES_KEY)
      .then((raw) => new Map<string, FailedThumbnail>(raw ? JSON.parse(raw) : []))
      .catch((e: unknown) => {
        logger.warn('provider', 'thumbnail_retries_unreadable', { error: getErrorMessage(e) })
        return new Map<string, FailedThumbnail>()
      })
    return failedThumbnails
  }

  /** Queues one write of the whole list, taken when the write runs. */
  function saveFailedThumbnails(failed: Map<string, FailedThumbnail>): void {
    if (saveQueued) return
    saveQueued = true
    saving = saving
      .then(() => {
        saveQueued = false
        return getService().storage.setItem(THUMBNAIL_RETRIES_KEY, JSON.stringify([...failed]))
      })
      .catch((e: unknown) => {
        logger.warn('provider', 'thumbnail_retries_unsaved', { error: getErrorMessage(e) })
      })
  }

  async function recordFailedThumbnail(id: string, fileId: string): Promise<void> {
    const failed = await loadFailedThumbnails()
    failed.set(id, { fileId, attempts: 0, nextAt: 0 })
    saveFailedThumbnails(failed)
  }

  /** The file's 512px thumbnail row, polled for until `thumbnailWaitMs` passes. */
  async function waitForThumbnailRow(fileId: string): Promise<FileRecord | null> {
    const deadline = Date.now() + thumbnailWaitMs
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, THUMBNAIL_POLL_MS))
      const thumb = await getService().thumbnails.getByFileIdAndSize(fileId, PROVIDER_THUMB_SIZE)
      if (thumb) return thumb
    }
    return null
  }

  /** One pass at one failed thumbnail. Removes it from `failed` once settled. */
  async function retryThumbnail(
    failed: Map<string, FailedThumbnail>,
    id: string,
    entry: FailedThumbnail,
    aborted: Promise<void>,
  ): Promise<void> {
    const service = getService()
    const row = await ops.queryProviderItem(db, id)
    // Gone, replaced by a version Finder asks about afresh, or downloaded, which
    // Finder thumbnails itself.
    if (!row || row.id !== entry.fileId || (row.onDevice ?? 0) === 1) {
      failed.delete(id)
      return
    }
    const thumb = await service.thumbnails.getByFileIdAndSize(entry.fileId, PROVIDER_THUMB_SIZE)
    if (thumb && thumb.size > MAX_INLINE_THUMBNAIL_BYTES) {
      failed.delete(id)
      return
    }
    if (thumb && !(await deps.thumbnailBytes.isLocal(thumb))) {
      const download = deps.thumbnailBytes.download(thumb, 'background').catch((e: unknown) => {
        logger.debug('provider', 'thumbnail_retry_failed', {
          thumbId: thumb.id,
          error: getErrorMessage(e),
        })
      })
      let stopped = false
      await Promise.race([download, aborted.then(() => (stopped = true))])
      if (stopped) return
      // Dropped from a full background queue without trying, so not a failure.
      if (service.downloads.wasDropped(thumb.id)) return
    }
    if (thumb && (await deps.thumbnailBytes.isLocal(thumb))) {
      failed.delete(id)
      return
    }
    entry.attempts += 1
    // The exponent stops growing well past the cap, where 2 ** n would reach
    // Infinity after about six weeks of hourly failures.
    const backoff = retryBackoffMs * 2 ** Math.min(entry.attempts - 1, 16)
    entry.nextAt = Date.now() + Math.min(backoff, MAX_THUMBNAIL_RETRY_BACKOFF_MS)
  }

  /** Whether this library is shown in a mount, where the system keeps its own copies. */
  async function mounted(): Promise<boolean> {
    return (await getService().settings.getMount()) !== null
  }

  /**
   * Records that the system holds the version `fileId` whole under
   * `stackId`, after a create or a save: the bytes it handed over are a
   * snapshot of the file it keeps in the mount.
   */
  async function recordInMount(stackId: string, fileId: string, bytes: number): Promise<void> {
    if (!(await mounted())) return
    await getService().mountCopies.upsertWhole({ stackId, fileId, bytes, usedAt: Date.now() })
  }

  /**
   * Keeps bytes the system handed back as the cache copy of `row`, when they
   * are its bytes and it needs them: it has no cache copy and no object on
   * the current indexer, so the uploader could not otherwise send it
   * (`mountRestore.ts`). Resolves true when the file at `stagedUri` was kept.
   *
   * Runs under the file's local copy lock, and gives up when something holds
   * it. A download of the file opens its cache path with a truncating write
   * once it has the lock, so bytes adopted outside it could be cut short or
   * replaced, and the uploader would send what was left. The file is asked
   * for again on a later restore pass if it still needs the bytes.
   */
  async function restoreCopy(
    row: ProviderChangeRow,
    stagedUri: string,
    staged: { size: number; hash: string },
  ): Promise<boolean> {
    const adoptFile = fsIO.adoptFile?.bind(fsIO)
    if (row.hash !== staged.hash || !(await mounted()) || !adoptFile) return false
    const service = getService()
    const restored = await deps.localCopyLock.tryRun(row.id, async () => {
      if ((await service.fs.readMeta(row.id)) !== null) return false
      const indexerURL = await service.settings.getIndexerURL()
      if ((await service.localObjects.countForFileOnIndexer(row.id, indexerURL)) > 0) return false
      await adoptFile({ id: row.id, type: row.type }, stagedUri, { hash: false })
      const now = Date.now()
      await service.fs.upsertMeta({ fileId: row.id, size: staged.size, addedAt: now, usedAt: now })
      return true
    })
    if (!restored.ran || !restored.value) return false
    await service.uploader.enqueueByIds([row.id])
    return true
  }

  /**
   * Deletes a version a Finder save just replaced when it never left this
   * device, so a file saved again and again uploads its newest bytes once,
   * not every save. A save is still unsent when the next one arrives if it
   * was held because the file was saved moments before, or if the Mac is
   * offline or uploads are backed up. Only this path calls it: a phone or
   * CLI import of a same-name file never deletes the version it stacks on.
   *
   * The version stays when it or one of its thumbnails has an object on any
   * indexer, since another device may have it, when a share link names it,
   * or when a batch already holds it, since its bytes are already in a slab.
   * The uploader lets go of it before the database check, so an upload that
   * finished before the check shows there as an object. The check and the
   * delete run in one transaction, so a share link made in between cannot
   * lose the version. Deleting removes its local copy and thumbnails too, as
   * deleting from the trash does.
   *
   * A version the check keeps, or one the check failed on, goes back on the
   * upload queue. The poll would take it again only with auto-scan uploads
   * on, and with them off nothing else would.
   */
  async function dropUnsentSave(replaced: { id: string; type: string }): Promise<void> {
    const service = getService()
    let withdrawn = false
    try {
      const taken = service.uploader.withdraw(replaced.id)
      if (taken === 'held') return
      withdrawn = taken === 'withdrawn'
      if (await service.files.deleteIfUnsentOlderVersion(replaced)) {
        logger.debug('provider', 'replaced_save_dropped', { fileId: replaced.id })
        return
      }
    } catch (e) {
      // The save itself succeeded, and a version left in place uploads as usual.
      logger.warn('provider', 'replaced_save_drop_failed', {
        fileId: replaced.id,
        error: getErrorMessage(e),
      })
    }
    if (!withdrawn) return
    await service.uploader.enqueueByIds([replaced.id]).catch((e) => {
      logger.warn('provider', 'replaced_save_requeue_failed', {
        fileId: replaced.id,
        error: getErrorMessage(e),
      })
    })
  }

  /** Reads one item. Hoisted because other verbs read back through it. */
  async function item(id: string): Promise<ProviderItem | null> {
    const service = getService()
    const directoryId = parseDirectoryProviderId(id)
    if (directoryId !== null) {
      const dir = await service.directories.getById(directoryId)
      if (!dir) return null
      return directoryToItem(dir, dir.parentId ? directoryProviderId(dir.parentId) : null)
    }

    const row = await ops.queryProviderItem(db, id)
    if (!row) return null
    const [found] = await itemsForFiles([row], parentOf)
    return found ?? null
  }

  return {
    item,

    async thumbnail(id) {
      if (parseDirectoryProviderId(id) !== null) return { kind: 'none' }
      const file = await currentRow(id)
      // Only images and videos get thumbnails on any platform. Anything else
      // is answered "none", which the OS keeps until the content changes.
      if (!file.type.startsWith('image/') && !file.type.startsWith('video/')) {
        return { kind: 'none' }
      }
      let thumb = await getService().thumbnails.getByFileIdAndSize(file.id, PROVIDER_THUMB_SIZE)
      if (!thumb && Date.now() - file.updatedAt < RECENT_VERSION_MS) {
        thumb = await waitForThumbnailRow(file.id)
      }
      // An error rather than "none": the device holding the file may not
      // have generated it yet. Error text reaches Finder, so it names no
      // file or row.
      if (!thumb) {
        await recordFailedThumbnail(id, file.id)
        throw new Error('No thumbnail yet for this file')
      }
      if (thumb.size > MAX_INLINE_THUMBNAIL_BYTES) {
        throw new Error(`Thumbnail is ${thumb.size} bytes, over the inline limit`)
      }
      const bytes = await deps.thumbnailBytes.read(thumb).catch((e: unknown) => {
        logger.warn('provider', 'thumbnail_download_failed', {
          thumbId: thumb.id,
          error: getErrorMessage(e),
        })
        return null
      })
      if (bytes === null) {
        await recordFailedThumbnail(id, file.id)
        throw new Error('Thumbnail did not download')
      }
      return { kind: 'image', mimeType: thumb.type, data: bytesToBase64(bytes) }
    },

    async retryThumbnails(signal) {
      const failed = await loadFailedThumbnails()
      const now = Date.now()
      const due = [...failed].filter(([, entry]) => entry.nextAt <= now)
      if (due.length === 0) return
      // The scheduler waits for this worker on shutdown. A stalled transfer
      // must not hold the daemon open, and cancelling the download itself
      // would also fail a Finder request waiting on the same file.
      let onAbort = () => {}
      const aborted = new Promise<void>((resolve) => {
        onAbort = resolve
        if (signal?.aborted) resolve()
        signal?.addEventListener('abort', onAbort, { once: true })
      })
      try {
        for (let i = 0; i < due.length && !signal?.aborted; i += THUMBNAIL_RETRY_CONCURRENCY) {
          await Promise.all(
            due
              .slice(i, i + THUMBNAIL_RETRY_CONCURRENCY)
              .map(([id, entry]) => retryThumbnail(failed, id, entry, aborted)),
          )
        }
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
      // Skipped after an abort, which means shutdown, when storage may close
      // before the write runs. The next run repeats what this one did.
      if (!signal?.aborted) saveFailedThumbnails(failed)
    },

    async fileIds(itemIds) {
      const ids: string[] = []
      for (const itemId of itemIds) {
        if (parseDirectoryProviderId(itemId) !== null) continue
        const row = await ops.queryProviderItem(db, itemId)
        if (row) ids.push(row.id)
      }
      return ids
    },

    async list(folderId, cursor) {
      /*
       * The whole library: what the system is told about without anyone having
       * browsed to it, because an extension tracking nothing owes it everything.
       * Folders first a page at a time, then files, so no reply is unbounded.
       * The file phase pages on the change cursor the delta feed uses, so a
       * client that reads the set and then follows changes never translates
       * between two cursor spaces.
       */
      if (folderId === WORKING_SET_ID) {
        const folderPage = parseFolderCursor(cursor)
        if (folderPage !== null) {
          return listWorkingSetFolders(folderPage.afterPath, folderPage.startSeq)
        }

        const parsed = cursor === undefined ? null : parseAnchor(cursor, await epoch())
        // An unreadable file-phase cursor restarts the listing from the top.
        // Reachable: a wipe mid-listing changes the epoch, and the shell's
        // in-flight cursor fails the check.
        if (parsed === null) return listWorkingSetFolders('', -1)
        const startSeq = /^\d+$/.test(parsed.startSeq) ? Number.parseInt(parsed.startSeq, 10) : 0
        const page = await ops.queryProviderChanges(db, null, parsed, pageSize)
        const items = await itemsForFiles(page.changed, parentOf)
        // The final page hands over the position captured when the listing
        // began, so the first delta request re-covers the whole listing
        // window; duplicates are the safe direction.
        return page.hasMore
          ? { items, cursor: await fileCursor(page.cursor, startSeq) }
          : { items, anchor: formatAnchor(await epoch(), { feedSeq: startSeq, id: PAST_ALL_IDS }) }
      }

      const path = await folderPath(folderId)
      // A folder that vanished between the OS listing it and asking for its
      // contents reads as empty. Reporting an error instead makes a file
      // browser show a failure for a folder the user already deleted.
      if (path === undefined) return { items: [] }

      // Subfolders page first, then files, each on a name keyset rather than
      // an offset, because an offset page re-skips every prior row and a
      // 100k-file folder pays that per page: `d:<hexSortKey>:<id>:<startSeq>`
      // pages children and `k:<hexSortKey>:<id>:<startSeq>` pages files. A
      // page that exhausts the children fills its remainder with the first
      // files, so a folder with few subfolders lists in one reply. The feed
      // position is captured before the first page and carried through, so
      // the final page's anchor covers the whole listing window; an
      // unreadable cursor restarts the listing, which re-delivers
      // idempotently.
      const dirPage = /^d:([0-9a-f]*):([^:]+):(\d+)$/.exec(cursor ?? '')
      const filePage = /^k:([0-9a-f]*):([^:]+):(\d+)$/.exec(cursor ?? '')
      const carried = dirPage?.[3] ?? filePage?.[3]
      const startSeq =
        carried !== undefined && Number.isSafeInteger(Number.parseInt(carried, 10))
          ? Number.parseInt(carried, 10)
          : (await ops.queryFeedMeta(db)).seq

      const scopeId = path === null ? UNFILED_DIRECTORY_ID : ((await dirIdFor(path)) ?? null)
      if (scopeId === null) return { items: [] }

      const items: ProviderItem[] = []
      let fileAfter: { nameSortKey: string; id: string } | null = null
      let fileBudget = pageSize
      if (filePage === null) {
        const after =
          dirPage === null ? null : { nameSortKey: decodePath(dirPage[1]) ?? '', id: dirPage[2] }
        const children = await ops.queryDirectoriesByParent(
          db,
          path === null ? null : scopeId,
          after,
          pageSize,
        )
        items.push(...children.map((dir) => directoryToItem(dir, folderId)))
        const last = children[children.length - 1]
        if (children.length === pageSize && last) {
          return { items, cursor: `d:${encodePath(last.nameSortKey)}:${last.id}:${startSeq}` }
        }
        fileBudget = pageSize - children.length
      } else {
        fileAfter = { nameSortKey: decodePath(filePage[1]) ?? '', id: filePage[2] }
      }

      const rows = await ops.queryProviderFolderFiles(db, scopeId, fileAfter, fileBudget)
      items.push(...(await itemsForFiles(rows, () => folderId)))

      if (rows.length === fileBudget && rows.length > 0) {
        const last = rows[rows.length - 1]
        return { items, cursor: `k:${encodePath(last.nameSortKey)}:${last.id}:${startSeq}` }
      }
      // The scope's first valid anchor: without it a cold enumerator would
      // expire, relist, and expire again forever, since only anchors this
      // namespace mints can pass the epoch check.
      const anchor = formatAnchor(await epoch(), { feedSeq: startSeq, id: PAST_ALL_IDS })
      return { items, anchor }
    },

    async changes(folderId, anchor) {
      const e = await epoch()
      const since = parseAnchor(anchor, e)
      // Another library's anchor, or noise: one expiry, the shell relists,
      // and the listing mints a fresh anchor.
      if (since === null) return expiredResponse(e)
      // The high-water mark is read before the window queries on purpose: a
      // window verified empty afterwards proves nothing landed in
      // (since, meta.seq], so advancing an idle anchor to meta.seq skips
      // nothing. Anchors that track the present are what make the departure
      // ledger prunable: below the horizon means "has not polled since".
      const meta = await ops.queryFeedMeta(db)
      if (since.feedSeq < meta.horizon) return expiredResponse(e)
      return folderId === WORKING_SET_ID
        ? workingSetChanges(e, since, meta.seq)
        : folderChanges(folderId, anchor, e, since, meta.seq)
    },

    async fetch(id, destPath) {
      const dest = requireHandoffPath(destPath)
      const row = await currentRow(id)
      const fileId = row.id
      const bytes = await exportLocal(fileId, dest)
      if (await mounted()) {
        // Recorded as bytes handed over, not as a whole copy. The system can
        // give up on a fetch after the file was placed for it, so the row
        // becomes whole, and the cache copy goes, only once the system lists
        // the file among those it holds.
        await getService().mountCopies.addRange({
          stackId: row.stackId,
          fileId,
          fileSize: row.size,
          bytes: row.size,
          usedAt: Date.now(),
        })
      }
      // A download can take minutes, and a newer version synced in meanwhile
      // would otherwise label these bytes, so the OS would keep them as it.
      const fetched = await versionItem(fileId)
      if (!fetched) throw new Error(`No file with id ${id}`)
      return { bytes, item: fetched }
    },

    async fetchRange(id, destPath, offset, length, version, strict) {
      const dest = requireHandoffPath(destPath)
      const file = await currentRow(id)
      const service = getService()
      // A caller that will discard any other version is refused, so it asks
      // again once it has learned of the new one. Otherwise the current
      // version is served, and the item returned names it. A file with no
      // hash has no content version to compare.
      if (strict && version !== undefined && file.hash !== '' && version !== file.hash) {
        throw new Error('That version of the file is no longer available')
      }
      const served = await versionItem(file.id)
      if (!served) throw new Error(`No file with id ${id}`)
      if (!downloadObject.downloadRangeToPath) {
        throw new Error('This host cannot fetch a byte range')
      }
      const sdk = getSdk()
      if (!sdk) throw new Error('SDK not initialized')
      const objects = await ops.queryObjectsForFile(db, file.id)
      if (!objects.length) throw new Error('No object available for download')

      // The shell rounds a request up to the alignment the system asked for,
      // so the last range of a file routinely asks for more bytes than the
      // file has. Clamping here is what keeps the served extent truthful.
      const start = Math.max(0, Math.min(offset, file.size))
      const want = Math.max(0, Math.min(length, file.size - start))
      if (want === 0) return { offset: start, bytes: 0, item: served }

      // Finder fetches several ranges at once, outside the download slots,
      // so each holds its read-ahead against the others while it runs.
      // A Finder read is a file someone just opened on the Mac.
      const reservation = deps.transferBudget.reserveDownload({ user: true })
      let bytes: number
      try {
        bytes = await downloadObject.downloadRangeToPath({
          object: objects[0],
          sdk,
          destPath: dest,
          offset: start,
          length: want,
          signal: new AbortController().signal,
          maxBufferedChunks: reservation.chunks,
        })
      } finally {
        reservation.release()
      }
      // macOS never lists a partly read file among the files it holds, so
      // these ranges are the only record that the bytes are on this device.
      if (await mounted()) {
        await service.mountCopies.addRange({
          stackId: file.stackId,
          fileId: file.id,
          fileSize: file.size,
          bytes,
          usedAt: Date.now(),
        })
      }
      // The shell reports this back as the range the system can now read. A
      // wrong one is invisible until a file reads short, so it is logged.
      logger.info('provider', 'range_served', {
        fileId: file.id,
        asked: `${offset}+${length}`,
        served: `${start}+${bytes}`,
        fileSize: file.size,
      })
      return { offset: start, bytes, item: served }
    },

    async progress(id) {
      const service = getService()
      const file = await ops.queryProviderItem(db, id)
      if (!file) return { received: 0, total: null }
      const download = service.downloads.getState().downloads[file.id]
      if (download) {
        // A download reports a fraction and never a byte count, so the size
        // has to come from the row. Reported in bytes anyway: a shell drawing
        // a progress bar out of these two numbers has no way to know which
        // unit it was handed.
        return { received: Math.round(download.progress * file.size), total: file.size }
      }
      const upload = service.uploads.getState().uploads[file.id]
      if (upload) {
        return { received: Math.round(upload.progress * upload.size), total: upload.size }
      }
      return { received: 0, total: null }
    },

    async create(parentId, finderName, kind, srcPath, saved) {
      const { at, base } = saved ?? {}
      // Finder hands every name over decomposed. Stored and compared as given,
      // it would miss a same-name file another app added composed.
      const name = normalizeName(finderName)
      const service = getService()
      if (kind === 'dir') {
        const path = await folderPath(parentId)
        if (path === undefined) throw new Error('No directory with that id')
        // The library can have the folder already, as one a restore from the
        // trash brought back while the shell still held it as new, and the
        // shell is then answered with that folder rather than refused.
        const there = await service.directories.getByPath(path ? `${path}/${name}` : name)
        if (there) return directoryToItem(there, parentId)
        const dir = await service.directories.create(name, path ?? undefined)
        return directoryToItem(dir, parentId)
      }

      const directoryId = await folderRowId(parentId)
      if (!srcPath) throw new Error('Creating a file needs the path holding its bytes')
      const source = requireHandoffPath(srcPath)
      if (!fsIO.adoptFile) throw new Error('This host cannot take ownership of a file by path')

      const id = uniqueId()
      // The staged file is named by a UUID, so the name the user chose
      // supplies the extension for types with no byte signature, such as
      // text. Bytes win otherwise, as they do for `sia add` and a phone's
      // import, so a file gets one type whichever app adds it.
      const type = (await service.fs.detectMimeType(source, name)) ?? 'application/octet-stream'
      const adopted = await fsIO.adoptFile({ id, type }, source)
      const now = Date.now()
      let had: string | undefined
      // One transaction: the uploader scans only files with a local copy
      // recorded, so a row committed without its fs record never uploads.
      try {
        await withTransaction(async (tx) => {
          const history = await tx.files.getVersionHistory(name, directoryId)
          const [newest] = history
          // The version these bytes were edited from can carry a later stamp
          // than their save, as when the shell's batch moved the file here
          // after the save, and the bytes would then not be current.
          const from = base ? history.find((v) => v.hash === base) : undefined
          // A shell sends bytes again when it stopped before it heard back,
          // and those add nothing where they are the current version, or a
          // version made from the same save, which keeps the save's time as
          // its createdAt whatever has stamped it since. Nor do the bytes of
          // the version they were edited from, unedited.
          had = history.find(
            (v) =>
              v.hash === adopted.hash &&
              (v === from || (at !== undefined && (v === newest || v.createdAt === at))),
          )?.id
          if (had) return
          const stamp =
            at === undefined
              ? // A same-name file from another device can carry a clock ahead
                // of this one, and stamped at now the new row would sit behind it.
                Math.max(now, (newest?.updatedAt ?? 0) + 1)
              : await tx.files.stampShellSave(name, directoryId, { at, baseId: from?.id })
          await tx.files.create(
            {
              id,
              name,
              type,
              kind: 'file',
              size: adopted.size,
              hash: adopted.hash,
              trashedAt: null,
              createdAt: at ?? now,
              updatedAt: stamp,
              mediaAssetId: null,
              addedAt: now,
              deletedAt: null,
            },
            undefined,
            // Created already filed: an insert at root followed by a move would
            // journal a departure from root that no reader ever saw.
            { directoryId },
          )
          await tx.fs.upsertMeta({ fileId: id, size: adopted.size, addedAt: now, usedAt: now })
        })
      } catch (e) {
        // The bytes are already in the file's slot but no row names them, and
        // the daemon runs no orphan sweep, so they would stay on disk for good.
        await fsIO.remove(id, type).catch(() => {})
        throw e
      }
      if (had) {
        await fsIO.remove(id, type)
        const there = await itemForRow(had)
        if (!there) throw new Error(`File ${had} could not be read back`)
        // A stop after the first send committed can have left the mount unrecorded.
        await recordInMount(there.id, had, adopted.size)
        return there.contentVersion === adopted.hash ? there : { ...there, stale: true }
      }
      // The uploader owns getting it to the indexer; this call only stages it.
      await service.uploader.enqueueByIds([id])

      // A name that already holds a file makes this row that file's newest
      // version, and the item is the one that file already was.
      const created = await itemForRow(id)
      if (!created) throw new Error(`Created file ${id} could not be read back`)
      await recordInMount(created.id, id, adopted.size)
      return created.contentVersion === adopted.hash ? created : { ...created, stale: true }
    },

    /**
     * New bytes become a new version row. Rewriting the current row would have
     * sync-up relabel its objects, whose bytes cannot change, with the new
     * hash. A new row has no object yet, so the uploader's scan retries it
     * after a restart or a failed attempt, and the item reads as not uploaded.
     */
    async write(id, srcPath, baseVersion) {
      const service = getService()
      const source = requireHandoffPath(srcPath)
      if (!fsIO.adoptFile) throw new Error('This host cannot take ownership of a file by path')
      const replaced = await currentRow(id)

      const versionId = uniqueId()
      const adopted = await fsIO.adoptFile({ id: versionId, type: replaced.type }, source)
      let outcome: Awaited<ReturnType<typeof service.files.addVersion>>
      try {
        outcome = await service.files.addVersion(replaced.id, {
          id: versionId,
          size: adopted.size,
          hash: adopted.hash,
          base: baseVersion ?? undefined,
        })
      } catch (e) {
        // No row names the adopted bytes, and the daemon runs no orphan sweep,
        // so they would stay on disk for good.
        await fsIO.remove(versionId, replaced.type).catch(() => {})
        throw e
      }
      if (outcome === 'stale') {
        // A hand-back of the version Finder last had, arriving after another
        // device's version replaced it, as a resend after an indexer change
        // can. The bytes are that older version, so they are discarded, and
        // `stale` has the shell tell macOS to fetch the current version. The
        // mount row keeps naming the older version, which is what Finder
        // holds until that fetch records the new one.
        await fsIO.remove(versionId, replaced.type)
        const current = await item(id)
        if (!current) throw new Error(`No file with id ${id}`)
        return { ...current, stale: true }
      }
      if (outcome !== 'added') {
        // Apps often rewrite a file without changing it. A version per such
        // save would upload and bill the same bytes again.
        const current = outcome === 'unchanged' ? await ops.queryProviderItem(db, id) : null
        const stagedUri = fsIO.uri(versionId, replaced.type)
        const kept =
          current !== null &&
          (await restoreCopy(current, stagedUri, adopted).catch(async (e) => {
            // As above: nothing else would ever remove the staged bytes.
            await fsIO.remove(versionId, replaced.type).catch(() => {})
            throw e
          }))
        if (!kept) await fsIO.remove(versionId, replaced.type)
        const unchanged = current ? await item(id) : null
        if (!current || !unchanged) throw new Error(`No file with id ${id}`)
        // The system holds exactly the bytes the current version has.
        if (current.hash === adopted.hash)
          await recordInMount(unchanged.id, current.id, current.size)
        return unchanged
      }
      await service.uploader.enqueueSave(id, versionId)

      // Freed now rather than by the eviction pass, which leaves a superseded version's copy for an
      // hour. An object on any indexer is enough: an older version left on an earlier indexer is
      // not worth keeping this copy to send to the current one.
      const uploaded = (await service.localObjects.countForFile(replaced.id)) > 0
      if (uploaded) await service.fs.removeFile({ id: replaced.id, type: replaced.type })

      const updated = await versionItem(versionId)
      if (!updated) throw new Error(`No file with id ${id}`)
      await recordInMount(updated.id, versionId, adopted.size)
      // After the mount record moves to the new version, so it never names a deleted one.
      if (!uploaded) await dropUnsentSave(replaced)
      return updated
    },

    async rename(id, newParentId, finderName) {
      // Normalized before the name comparisons below, which would otherwise
      // read every rename Finder reports as a change and bump the file.
      const newName = normalizeName(finderName)
      const service = getService()
      const directoryId = parseDirectoryProviderId(id)

      if (directoryId !== null) {
        const dir = await service.directories.getById(directoryId)
        if (!dir) throw new Error('No directory with that id')
        if (dir.name !== newName) await service.directories.rename(directoryId, newName)
        const destination = await folderPath(newParentId)
        if (destination === undefined) throw new Error('No directory with that id')
        const current = await service.directories.getById(directoryId)
        if (current && ops.directoryParentPath(current.path) !== destination) {
          await service.directories.moveDirectory(directoryId, destination)
        }
        const moved = await item(id)
        if (!moved) throw new Error('No directory with that id')
        return moved
      }

      const file = await currentRow(id)
      if (file.name !== newName) await service.files.renameFile(file.id, newName)

      // Moves the whole version stack. Moving the single current row would
      // split a file's history across two folders.
      await service.files.moveFile(file.id, await folderRowId(newParentId))

      // Landing on a name another file holds merges the two, and the merged
      // file may be the other one's item.
      const updated = await itemForRow(file.id)
      if (!updated) throw new Error(`No file with id ${id}`)
      // The system now knows these bytes by the merged file's id.
      if (updated.id !== id) await service.mountCopies.rekey(file.id, updated.id)
      return updated
    },

    async mountChanged() {
      deps.mountHint.hint()
    },

    async touch(stackIds) {
      const service = getService()
      const now = Date.now()
      for (const stackId of stackIds) {
        const row = await ops.queryProviderItem(db, stackId)
        // Written directly: a read through `getFileUri` moves `usedAt` at
        // most once per `usedAtUpdateIntervalMs`, and the system reads its
        // own copy without asking this device at all, so this is the only
        // use it sees.
        if (row) await service.fs.updateMetaUsedAt(row.id, now)
      }
      await service.mountCopies.touch(stackIds, now)
    },

    async trash(id) {
      const service = getService()
      const directoryId = parseDirectoryProviderId(id)
      // The folder a delete leaves empty stays on this Mac. Finder and the
      // shell create into a folder by its item id, and `rm Docs/a.txt` then
      // `cp b.txt Docs/` would fail if the delete had removed Docs. Other
      // devices still drop it once its last file is gone.
      if (directoryId !== null) {
        // Cascades to the files inside, all reversibly.
        await service.directories.deleteAndTrashFiles(directoryId, { keepParent: true })
        return
      }
      // Always reversible. The OS owns permanent delete, and a shell mistake
      // must never be unrecoverable.
      const file = await ops.queryProviderItem(db, id)
      if (file) await service.files.trashFile(file.id, { keepFolder: true })
      // The system removes its copy of a file it deleted.
      await service.mountCopies.delete([id])
    },

    async restore(id, version) {
      // Only the version the caller holds. Another one would come back as
      // the current version, and the caller would drop the bytes it holds to
      // take it. Nothing comes back for a file with a live version, which is
      // answered as it is.
      await getService().files.restoreTrashedVersion(id, version)
      return item(id)
    },

    async applyBatch(batch) {
      const service = getService()
      const applied = await service.files.applyProviderBatch(batch)
      for (const [i, entry] of batch.files.entries()) {
        const rowId = applied.rowIds[i]
        if (rowId === null) continue
        const now = await itemForRow(rowId)
        if (!now) {
          await service.mountCopies.delete([entry.id])
          continue
        }
        if (now.id === entry.id) continue
        // A file moved onto another's name merges into it, and the system
        // now knows its bytes by that file's id. `rekey` finds the row by the
        // version it holds, which after a save is not the one with the file's id.
        const copy = await service.mountCopies.read(entry.id)
        if (copy) await service.mountCopies.rekey(copy.fileId, now.id)
      }
      return { files: applied.files }
    },
  }
}

/**
 * Collapses `.`, `..`, and repeated separators without touching the disk.
 *
 * Text only, because a fetch names a destination that does not exist yet and
 * there is nothing on disk to resolve. Nothing here follows a link.
 *
 * A Windows path, told by its drive letter, is read with either separator and
 * comes back with forward slashes, which Windows takes as well. Read as one
 * segment, as a path with only backslashes would be, it could never sit under
 * the handoff directory, and its `..` would go unresolved.
 */
function normalizePath(input: string): string {
  const windows = /^[a-zA-Z]:[\\/]/.test(input)
  // The drive, which `..` can never climb past.
  const prefix = windows ? input.slice(0, 2) : ''
  const rest = windows ? input.slice(2).replace(/\\/g, '/') : input
  const isAbsolute = rest.startsWith('/')
  const parts: string[] = []
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
      else if (!isAbsolute) parts.push('..')
      continue
    }
    parts.push(segment)
  }
  return `${prefix}${isAbsolute ? '/' : ''}${parts.join('/')}`
}

/**
 * A path as it compares. A Windows drive letter folds, since Windows reads it
 * in either case. The rest compares exactly, because JavaScript's case folding
 * matches names NTFS keeps apart, such as `İ` and `i̇`, and a provider builds
 * its paths from the same handoff directory the daemon is given.
 */
function comparable(path: string): string {
  return /^[a-zA-Z]:\//.test(path) ? path[0].toLowerCase() + path.slice(1) : path
}
