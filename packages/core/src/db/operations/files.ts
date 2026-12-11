import { logger } from '@siastorage/logger'
import type { DatabaseAdapter, SQLParam } from '../../adapters/db'
import type { LocalObject, LocalObjectRef, LocalObjectRefRow } from '../../encoding/localObject'
import { localObjectRefFromStorageRow } from '../../encoding/localObject'
import type { ContentHash } from '../../lib/contentHash'
import { refinesContainer } from '../../lib/detectMimeType'
import { getMimeTypeFromExtension } from '../../lib/fileTypes'
import { normalizeName } from '../../lib/names'
import { naturalSortKey } from '../../lib/naturalSortKey'
import { uniqueId } from '../../lib/uniqueId'
import type { FileRecord, FileRecordRow, FileUpdate, UpdatedAtWrite } from '../../types/files'
import * as sql from '../sql'
import { markImportFileAdded, markImportFileDuplicate } from './imports'
import { buildRecordFilter } from './library'
import {
  flagObjectsForFiles,
  insertObject,
  queryObjectRefsForFile,
  queryObjectsForFile,
} from './localObjects'
import { hasFewLocalCopies, upsertFsMeta } from './fs'
import { getOrCreateTag, insertFileTag } from './tags'
import { tombstoneFilesAndThumbnails, trashFilesAndThumbnails } from './trash'
import { restampTo } from './versionStamps'

/*
 * A version stack is every live row (kind 'file', neither trashed nor
 * tombstoned) sharing a name and directoryId. Recalculating a stack picks its
 * current row, the newest by (updatedAt, id), and settles its stackId, the
 * file-level id every live row of the stack carries.
 *
 * A new row takes its stack's id when inserted (a trigger in the feed
 * migration). When stacks merge, the id of the newest row wins. When one id
 * ends up on two stacks, because sync-down applies a rename one object event
 * at a time or a restored version's stack has since been renamed, the stack
 * holding its newest row keeps it, except that a stack outside this
 * recalculation keeps it while it still has a current row, so a restored old
 * version never takes over the live file's item. A stack left without an id
 * takes its newest row's id, or a fresh one while another stack still carries
 * that id.
 */
type StackRow = {
  id: string
  name: string
  directoryId: string | null
  stackId: string
  updatedAt: number
  current: number
}

const LIVE_FILE = `kind = 'file' AND trashedAt IS NULL AND deletedAt IS NULL`

/** A trashed row's folder to restore to, '' for the top of the library, and null for any other row. */
const TRASHED_FROM_OR_NULL = `CASE WHEN trashedAt IS NOT NULL THEN coalesce(trashedFrom, '') END`
const STACK_COLUMNS = 'id, name, directoryId, stackId, updatedAt, current'

const isNewer = (a: StackRow, b: StackRow) =>
  a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && a.id > b.id)
const stackKey = (row: StackRow) => `${row.name}\0${row.directoryId ?? ''}`

/** Writes each stack's id onto its rows, given every live row of the stacks in scope. */
async function assignStackIds(db: DatabaseAdapter, rows: StackRow[]): Promise<void> {
  const stacks = new Map<string, StackRow[]>()
  for (const row of rows) {
    const stack = stacks.get(stackKey(row))
    if (stack) stack.push(row)
    else stacks.set(stackKey(row), [row])
  }
  const ids = new Set(rows.map((r) => r.stackId))
  for (const stack of stacks.values()) {
    stack.sort((a, b) => (isNewer(a, b) ? -1 : 1))
    ids.add(stack[0].id)
  }
  if (ids.size === 0) return
  // Named because a library the planner has no statistics for yet, which is
  // every new one, gets this list read through the kind index: every file row.
  const carriers = await db.getAllAsync<StackRow>(
    `SELECT ${STACK_COLUMNS} FROM files INDEXED BY idx_files_stackId
     WHERE stackId IN (${[...ids].map(() => '?').join(',')}) AND ${LIVE_FILE}`,
    ...ids,
  )
  const byStackId = new Map<string, StackRow[]>()
  for (const carrier of carriers) {
    const group = byStackId.get(carrier.stackId)
    if (group) group.push(carrier)
    else byStackId.set(carrier.stackId, [carrier])
  }
  const elsewhere = (id: string, key: string) =>
    (byStackId.get(id) ?? []).filter((c) => stackKey(c) !== key)

  for (const [key, stack] of stacks) {
    const kept = stack.find((row) =>
      elsewhere(row.stackId, key).every((c) =>
        stacks.has(stackKey(c)) ? isNewer(row, c) : c.current === 0,
      ),
    )
    const target =
      kept?.stackId ?? (elsewhere(stack[0].id, key).length > 0 ? uniqueId() : stack[0].id)
    const stale = stack.filter((row) => row.stackId !== target).map((row) => row.id)
    if (stale.length === 0) continue
    await db.runAsync(
      `UPDATE files SET stackId = ? WHERE id IN (${stale.map(() => '?').join(',')})`,
      target,
      ...stale,
    )
  }
}

export async function recalculateCurrentForGroup(
  db: DatabaseAdapter,
  name: string,
  directoryId: string | null,
): Promise<void> {
  const dirCondition = directoryId === null ? 'directoryId IS NULL' : 'directoryId = ?'
  const dirParams = directoryId === null ? [name] : [name, directoryId]

  // Both statements order by the version-group index's columns. Unordered, the
  // planner picks the kind index and reads every file row, once per recalculation.
  const stackRows = `SELECT id FROM files WHERE name = ? AND ${dirCondition} AND ${LIVE_FILE}
     ORDER BY updatedAt DESC, id DESC`
  await assignStackIds(
    db,
    await db.getAllAsync<StackRow>(
      `SELECT ${STACK_COLUMNS} FROM files WHERE name = ? AND ${dirCondition} AND ${LIVE_FILE}
       ORDER BY updatedAt DESC, id DESC`,
      ...dirParams,
    ),
  )
  // One statement, so no reader sees the stack with no current row: a provider feed page read
  // between a demote and a promote would report the file deleted.
  const winner = `(${stackRows} LIMIT 1)`
  await db.runAsync(
    `UPDATE files SET current = (id = ${winner})
     WHERE id IN (${stackRows}) AND current IS NOT (id = ${winner})`,
    ...dirParams,
    ...dirParams,
    ...dirParams,
  )
}

/** The DISTINCT (name, directoryId) groups the given `kind = 'file'` rows sit in. */
export async function queryNameDirGroups(
  db: DatabaseAdapter,
  fileIds: string[],
): Promise<{ name: string; directoryId: string | null }[]> {
  if (fileIds.length === 0) return []
  const ph = fileIds.map(() => '?').join(',')
  return db.getAllAsync<{ name: string; directoryId: string | null }>(
    `SELECT DISTINCT name, directoryId FROM files WHERE id IN (${ph}) AND kind = 'file'`,
    ...fileIds,
  )
}

/** Groups per statement when recalculating, which bounds the stack ids assignStackIds binds. */
const RECALC_BATCH = 500

/**
 * Recalculates every stack in `groups` a batch at a time, the groups passed as
 * one JSON parameter. A folder delete or restore recalculates a stack per file,
 * and one statement pair per batch is what keeps that from being a query per
 * file inside its transaction.
 */
export async function recalculateCurrentForGroups(
  db: DatabaseAdapter,
  groups: { name: string; directoryId: string | null }[],
): Promise<void> {
  const unique = [...new Map(groups.map((g) => [`${g.name}\0${g.directoryId ?? ''}`, g])).values()]
  for (let i = 0; i < unique.length; i += RECALC_BATCH) {
    await recalculateStacks(
      db,
      `SELECT json_extract(value, '$.name') AS name, json_extract(value, '$.directoryId') AS directoryId
       FROM json_each(?)`,
      [JSON.stringify(unique.slice(i, i + RECALC_BATCH))],
    )
  }
}

export async function recalculateCurrentForFileIds(
  db: DatabaseAdapter,
  fileIds: string[],
): Promise<void> {
  if (fileIds.length === 0) return
  const ph = fileIds.map(() => '?').join(',')
  await recalculateStacks(
    db,
    `SELECT DISTINCT name, directoryId FROM files WHERE id IN (${ph}) AND kind = 'file'`,
    fileIds,
  )
}

/**
 * Recalculates the stacks whose (name, directoryId) rows `groupsSql` selects.
 * CROSS JOIN makes SQLite read the groups first and find each one's rows by
 * the name index. It knows nothing of how many rows json_each gives, and left
 * to choose it reads every file and scans the groups for each.
 */
async function recalculateStacks(
  db: DatabaseAdapter,
  groupsSql: string,
  params: SQLParam[],
): Promise<void> {
  await assignStackIds(
    db,
    await db.getAllAsync<StackRow>(
      `SELECT f2.id, f2.name, f2.directoryId, f2.stackId, f2.updatedAt, f2.current
       FROM (${groupsSql}) g CROSS JOIN files f2
         ON f2.name = g.name AND f2.directoryId IS g.directoryId
       WHERE f2.kind = 'file' AND f2.trashedAt IS NULL AND f2.deletedAt IS NULL`,
      ...params,
    ),
  )
  // One statement for the same reason as recalculateCurrentForGroup.
  await db.runAsync(
    `WITH ranked AS (
       SELECT f2.id AS id, ROW_NUMBER() OVER (
         PARTITION BY f2.name, f2.directoryId
         ORDER BY f2.updatedAt DESC, f2.id DESC
       ) AS rn
       FROM (${groupsSql}) g CROSS JOIN files f2
         ON f2.name = g.name AND f2.directoryId IS g.directoryId
       WHERE f2.kind = 'file' AND f2.trashedAt IS NULL AND f2.deletedAt IS NULL
     )
     UPDATE files SET current = (id IN (SELECT id FROM ranked WHERE rn = 1))
     WHERE id IN (SELECT id FROM ranked)
       AND current IS NOT (id IN (SELECT id FROM ranked WHERE rn = 1))`,
    ...params,
  )
}

export const FILE_ROW_COLUMNS =
  'id, name, size, createdAt, updatedAt, type, kind, mediaAssetId, hash, addedAt, thumbForId, thumbSize, trashedAt, deletedAt, lostReason'

export const FILE_ROW_COLUMNS_F = FILE_ROW_COLUMNS.split(', ')
  .map((c) => `f.${c}`)
  .join(', ')

export async function queryFilesByIds(
  db: DatabaseAdapter,
  ids: string[],
): Promise<Map<string, FileRecordRow>> {
  const result = new Map<string, FileRecordRow>()
  if (ids.length === 0) return result
  const ph = ids.map(() => '?').join(',')
  const rows = await db.getAllAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS} FROM files WHERE id IN (${ph})`,
    ...ids,
  )
  for (const row of rows) {
    result.set(row.id, row)
  }
  return result
}

export async function queryFilesByObjectIds(
  db: DatabaseAdapter,
  objectIds: string[],
  indexerURL: string,
): Promise<Map<string, FileRecordRow>> {
  const result = new Map<string, FileRecordRow>()
  if (objectIds.length === 0) return result
  const ph = objectIds.map(() => '?').join(',')
  const rows = await db.getAllAsync<FileRecordRow & { objectId: string }>(
    `SELECT o.id AS objectId, ${FILE_ROW_COLUMNS_F}
     FROM objects o
     JOIN files f ON f.id = o.fileId
     WHERE o.indexerURL = ? AND o.id IN (${ph})`,
    indexerURL,
    ...objectIds,
  )
  for (const row of rows) {
    result.set(row.objectId, row)
  }
  return result
}

export async function queryDirectoryIdsForFiles(
  db: DatabaseAdapter,
  fileIds: string[],
): Promise<string[]> {
  if (fileIds.length === 0) return []
  const ph = fileIds.map(() => '?').join(',')
  const rows = await db.getAllAsync<{ directoryId: string }>(
    `SELECT DISTINCT directoryId FROM files WHERE id IN (${ph}) AND directoryId IS NOT NULL`,
    ...fileIds,
  )
  return rows.map((r) => r.directoryId)
}

export function transformRow<T extends LocalObjectRef = LocalObjectRef>(
  row: FileRecordRow,
  objects?: T[],
): FileRecordRow & { objects: Record<string, T> } {
  const objectsMap: Record<string, T> = {}
  for (const o of objects || []) {
    objectsMap[o.indexerURL] = o
  }
  return {
    id: row.id,
    name: row.name,
    size: row.size,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    addedAt: row.addedAt,
    type: row.type,
    kind: row.kind ?? 'file',
    mediaAssetId: row.mediaAssetId,
    hash: row.hash,
    thumbForId: row.thumbForId ?? undefined,
    thumbSize: row.thumbSize ?? undefined,
    trashedAt: row.trashedAt ?? null,
    deletedAt: row.deletedAt ?? null,
    lostReason: row.lostReason ?? null,
    objects: objectsMap,
  }
}

export async function insertFile(
  db: DatabaseAdapter,
  fileRecord: Omit<FileRecord, 'objects'>,
  options?: { skipCurrentRecalc?: boolean; directoryId?: string | null },
): Promise<void> {
  const {
    id,
    name,
    size,
    createdAt,
    updatedAt,
    type,
    kind,
    mediaAssetId,
    hash,
    addedAt,
    thumbForId,
    thumbSize,
    trashedAt,
    deletedAt,
    lostReason,
  } = fileRecord
  // directoryId is a files column but not a FileRecord field; it arrives
  // separately via options.directoryId.
  const hasDirectoryId = options?.directoryId !== undefined
  await db.withTransactionAsync(async (tx) => {
    await sql.insert(tx, 'files', {
      id,
      name,
      nameSortKey: naturalSortKey(name),
      size,
      createdAt,
      updatedAt,
      type,
      kind,
      mediaAssetId,
      hash,
      addedAt,
      thumbForId,
      thumbSize,
      trashedAt,
      deletedAt,
      lostReason,
      ...(hasDirectoryId ? { directoryId: options?.directoryId ?? null } : {}),
    })
    if (kind === 'file' && !options?.skipCurrentRecalc) {
      const row = await tx.getFirstAsync<{ directoryId: string | null }>(
        'SELECT directoryId FROM files WHERE id = ?',
        id,
      )
      await recalculateCurrentForGroup(tx, name, row?.directoryId ?? null)
    }
  })
}

/**
 * Adds new bytes as the next version of the stack `replacesId` sits in: a row
 * with the replaced row's name, folder, type, creation time and tags, and the
 * new size and hash, with its local copy recorded. The replaced row keeps its
 * objects, which still hold its own bytes.
 *
 * Its clock is stamped past every live version's, so it becomes current even
 * over another device's version carrying a skewed future clock.
 *
 * One transaction, because a row with no fs record is never picked up by the
 * uploader's scan: a crash between the two would strand the save locally.
 * Returns 'missing' when `replacesId` names no live file, and 'unchanged' when
 * the stack's newest version already holds these bytes. Returns 'stale', adding
 * nothing, when the bytes are the `base` version the writer started from and
 * the newest version is another. Those bytes are an unedited copy of a version
 * that has since been replaced, and adding them would roll the file back to
 * it. Both are checked inside
 * the transaction: another device's version can arrive while the caller is
 * still adopting the bytes.
 */
export async function insertNextVersion(
  db: DatabaseAdapter,
  replacesId: string,
  version: { id: string; size: number; hash: ContentHash; base?: string },
): Promise<'added' | 'unchanged' | 'stale' | 'missing'> {
  return sql.transaction(db, async (tx) => {
    const replaced = await tx.getFirstAsync<{
      name: string
      type: string
      createdAt: number
      directoryId: string | null
    }>(
      `SELECT name, type, createdAt, directoryId FROM files WHERE id = ? AND ${LIVE_FILE}`,
      replacesId,
    )
    if (!replaced) return 'missing'
    const newest = await tx.getFirstAsync<{ updatedAt: number; hash: string }>(
      `SELECT updatedAt, hash FROM files
       WHERE name = ? AND directoryId IS ? AND ${LIVE_FILE}
       ORDER BY updatedAt DESC, id DESC
       LIMIT 1`,
      replaced.name,
      replaced.directoryId,
    )
    if (newest?.hash === version.hash) return 'unchanged'
    if (newest && version.base !== undefined && version.hash === version.base) return 'stale'
    const now = Date.now()
    await insertFile(
      tx,
      {
        id: version.id,
        name: replaced.name,
        type: replaced.type,
        kind: 'file',
        size: version.size,
        hash: version.hash,
        createdAt: replaced.createdAt,
        updatedAt: Math.max(now, (newest?.updatedAt ?? 0) + 1),
        addedAt: now,
        mediaAssetId: null,
        trashedAt: null,
        deletedAt: null,
        lostReason: null,
      },
      { directoryId: replaced.directoryId },
    )
    await tx.runAsync(
      'INSERT INTO file_tags (fileId, tagId) SELECT ?, tagId FROM file_tags WHERE fileId = ?',
      version.id,
      replacesId,
    )
    await upsertFsMeta(tx, { fileId: version.id, size: version.size, addedAt: now, usedAt: now })
    return 'added'
  })
}

type FileRecordCursorColumn = 'createdAt' | 'updatedAt' | 'addedAt'

export type FileQueryOpts = {
  limit?: number
  after?: { value: number; id: string }
  order: 'ASC' | 'DESC'
  orderBy?: FileRecordCursorColumn
  pinned?: {
    indexerURL: string
    isPinned: boolean
  }
  fileExistsLocally?: boolean
  excludeIds?: string[]
  /** Only rows with these ids. */
  ids?: string[]
  /** Include kind='thumb' rows. Default: only kind='file'. */
  includeThumbnails?: boolean
  /** Include superseded versions (current=0). Default: current version only. */
  includeOldVersions?: boolean
  /** Include trashed rows. Default: excluded. */
  includeTrashed?: boolean
  /** Include tombstoned rows. Default: excluded. */
  includeDeleted?: boolean
}

/*
 * Rows that need a local copy can be found from either end. Starting from fs
 * looks each local copy up in files, so it reads as many rows as there are
 * copies. Starting from files walks the library and checks each row for a copy
 * and an object, so when few rows match it reads every row of the library.
 *
 * A count or sum has no LIMIT to stop at, so it always starts from fs and
 * reads every local copy once. A page walked in sort order stops at its
 * LIMIT, which is quick when most local copies are waiting, as during a large
 * import or on a phone that keeps its library on the device, where starting
 * from fs would read every copy and sort the matches first. So a page starts
 * from fs only while there are few local copies. An id list is always read by
 * its primary key.
 */
function startsFromLocalCopies(opts: FileQueryOpts): boolean {
  return opts.fileExistsLocally === true && opts.ids === undefined
}

function buildFileRecordsQuery(
  opts: FileQueryOpts,
  tableAlias: string,
  fromLocalCopies: boolean,
): {
  from: string
  where: string
  params: (string | number)[]
  orderExpr: string
  limitExpr: string
} {
  const {
    limit,
    after,
    order,
    pinned,
    orderBy,
    fileExistsLocally,
    excludeIds,
    ids,
    includeThumbnails,
    includeOldVersions,
    includeTrashed,
    includeDeleted,
  } = opts
  const sortColumn: FileRecordCursorColumn = orderBy ?? 'createdAt'

  const params: (string | number)[] = []

  const whereClauses: string[] = []

  if (after) {
    if (order === 'ASC') {
      whereClauses.push(
        `((${tableAlias}.${sortColumn} > ?) OR (${tableAlias}.${sortColumn} = ? AND ${tableAlias}.id > ?))`,
      )
    } else {
      whereClauses.push(
        `((${tableAlias}.${sortColumn} < ?) OR (${tableAlias}.${sortColumn} = ? AND ${tableAlias}.id < ?))`,
      )
    }
    params.push(after.value, after.value, after.id)
  }

  if (pinned) {
    const existsExpr = pinned.isPinned
      ? `EXISTS (SELECT 1 FROM objects s WHERE s.fileId = ${tableAlias}.id AND s.indexerURL = ?)`
      : `NOT EXISTS (SELECT 1 FROM objects s WHERE s.fileId = ${tableAlias}.id AND s.indexerURL = ?)`
    whereClauses.push(existsExpr)
    params.push(pinned.indexerURL)
  }

  // SQLite runs an EXISTS once for each row of files. CROSS JOIN makes fs the
  // outer table instead, an order SQLite never changes.
  const aliasDecl = tableAlias === 'files' ? 'files' : `files ${tableAlias}`
  const from = fromLocalCopies
    ? `fs fsMeta CROSS JOIN ${aliasDecl} ON ${tableAlias}.id = fsMeta.fileId`
    : aliasDecl
  if (fileExistsLocally !== undefined && !fromLocalCopies) {
    const exists = `EXISTS (SELECT 1 FROM fs fsMeta WHERE fsMeta.fileId = ${tableAlias}.id)`
    whereClauses.push(fileExistsLocally ? exists : `NOT ${exists}`)
  }

  if (ids) {
    whereClauses.push(`${tableAlias}.id IN (${ids.map(() => '?').join(', ')})`)
    params.push(...ids)
  }

  if (excludeIds && excludeIds.length > 0) {
    const placeholders = excludeIds.map(() => '?').join(', ')
    whereClauses.push(`${tableAlias}.id NOT IN (${placeholders})`)
    params.push(...excludeIds)
  }

  // Last, because SQLite checks these subquery terms in the order written,
  // and with thumbnails included and old versions excluded this one looks up
  // each thumbnail's original. The object and local-copy checks above are
  // single index lookups that rule out most rows first.
  whereClauses.push(
    buildRecordFilter(tableAlias, {
      includeThumbnails,
      includeOldVersions,
      includeTrashed,
      includeDeleted,
    }),
  )

  const where = `WHERE ${whereClauses.join(' AND ')}`

  const orderExpr = `${tableAlias}.${sortColumn} ${order}, ${tableAlias}.id ${order}`
  const limitExpr = limit !== undefined && Number.isFinite(limit) ? ` LIMIT ${limit | 0}` : ''

  return {
    from,
    where,
    params,
    orderExpr,
    limitExpr,
  }
}

export async function queryFileCount(db: DatabaseAdapter, opts: FileQueryOpts): Promise<number> {
  const { from, where, params } = buildFileRecordsQuery(opts, 'files', startsFromLocalCopies(opts))
  const row = await db.getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) as count FROM ${from} ${where}`,
    ...params,
  )
  return row?.count ?? 0
}

export async function queryFileStats(
  db: DatabaseAdapter,
  opts: FileQueryOpts,
): Promise<{ count: number; totalBytes: number }> {
  const { from, where, params } = buildFileRecordsQuery(opts, 'files', startsFromLocalCopies(opts))
  const row = await db.getFirstAsync<{ count: number; totalBytes: number }>(
    `SELECT COUNT(*) as count, COALESCE(SUM(files.size), 0) as totalBytes FROM ${from} ${where}`,
    ...params,
  )
  return { count: row?.count ?? 0, totalBytes: row?.totalBytes ?? 0 }
}

export async function queryFiles(db: DatabaseAdapter, opts: FileQueryOpts): Promise<FileRecord[]> {
  const fromLocalCopies = startsFromLocalCopies(opts) && (await hasFewLocalCopies(db))
  const { from, where, params, orderExpr, limitExpr } = buildFileRecordsQuery(
    opts,
    'f',
    fromLocalCopies,
  )

  const joined = await db.getAllAsync<
    FileRecordRow &
      LocalObjectRefRow & {
        objectId: string
        objectCreatedAt: number
        objectUpdatedAt: number
      }
  >(
    `SELECT ${FILE_ROW_COLUMNS_F},
            o.fileId as fileId, o.indexerURL as indexerURL, o.id as objectId,
            o.createdAt as objectCreatedAt, o.updatedAt as objectUpdatedAt
     FROM ${from}
     LEFT JOIN objects o ON o.fileId = f.id
     ${where}
     ORDER BY ${orderExpr}${limitExpr}`,
    ...params,
  )

  const byId: Map<string, FileRecordRow> = new Map()
  const objectsById: Map<string, LocalObjectRef[]> = new Map()

  for (const r of joined) {
    if (!byId.has(r.id)) {
      byId.set(r.id, r)
    }
    if (r.fileId && r.indexerURL) {
      const arr = objectsById.get(r.id) || []
      arr.push(
        localObjectRefFromStorageRow({
          ...r,
          id: r.objectId,
          createdAt: r.objectCreatedAt,
          updatedAt: r.objectUpdatedAt,
        }),
      )
      objectsById.set(r.id, arr)
    }
  }

  return Array.from(byId.values()).map((row) => {
    return transformRow(row, objectsById.get(row.id))
  })
}

export async function queryFileByObjectId(
  db: DatabaseAdapter,
  objectId: string,
  indexerURL: string,
): Promise<FileRecordRow | null> {
  return db.getFirstAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS} FROM files WHERE id IN (SELECT fileId FROM objects WHERE id = ? AND indexerURL = ?) LIMIT 1`,
    objectId,
    indexerURL,
  )
}

/**
 * Returns the current version of every file matching one of `names` in
 * `directoryId`. `directoryId` is null-safe via SQLite's IS operator.
 */
export async function queryCurrentFilesByNamesInDirectory(
  db: DatabaseAdapter,
  names: string[],
  directoryId: string | null,
): Promise<FileRecordRow[]> {
  if (names.length === 0) return []
  const ph = names.map(() => '?').join(',')
  return db.getAllAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS} FROM files
     WHERE name IN (${ph})
       AND directoryId IS ?
       AND current = 1
       AND trashedAt IS NULL
       AND deletedAt IS NULL
       AND kind = 'file'`,
    ...names,
    directoryId,
  )
}

export async function queryFilesByContentHashes(
  db: DatabaseAdapter,
  contentHashes: ContentHash[],
): Promise<FileRecordRow[]> {
  if (contentHashes.length === 0) return []
  const ph = contentHashes.map(() => '?').join(',')
  return db.getAllAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS} FROM files WHERE deletedAt IS NULL AND trashedAt IS NULL AND hash IN (${ph})`,
    ...contentHashes,
  )
}

export async function queryFileByContentHash(
  db: DatabaseAdapter,
  hash: ContentHash,
): Promise<FileRecordRow | null> {
  const row = await db.getFirstAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS} FROM files WHERE deletedAt IS NULL AND trashedAt IS NULL AND hash = ?`,
    hash,
  )
  if (!row) {
    logger.debug('db', 'file_not_found_by_hash', { hash })
  }
  return row
}

/**
 * Finalize content-dedup: the id of a live finalized file with this content
 * hash already in `directoryId`, or null. Live-only (trashedAt/deletedAt IS
 * NULL) so a manual re-import of a deleted file still finalizes; directory
 * matching is null-safe via SQLite's IS.
 */
export async function queryFinalizedFileIdByContentHashInDirectory(
  db: DatabaseAdapter,
  hash: ContentHash,
  directoryId: string | null,
): Promise<string | null> {
  const row = await db.getFirstAsync<{ id: string }>(
    `SELECT id FROM files
     WHERE hash = ? AND directoryId IS ? AND kind = 'file'
       AND trashedAt IS NULL AND deletedAt IS NULL
     LIMIT 1`,
    hash,
    directoryId,
  )
  return row?.id ?? null
}

export async function queryFileById(
  db: DatabaseAdapter,
  id: string,
): Promise<FileRecordRow | null> {
  const row = await db.getFirstAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS} FROM files WHERE id = ?`,
    id,
  )
  if (!row) {
    logger.debug('db', 'file_not_found', { id })
  }
  return row
}

/**
 * Returns the (name, directoryId) that identifies a file's version stack, or
 * null if the id is unknown. The stack-wide rename/move/trash/tombstone facade
 * methods use this to resolve which stack a given id belongs to before acting
 * on every version in it.
 */
/**
 * The stack a file belongs to, by name and folder. A file in the trash is in
 * no folder, so `trashedFrom` names the folder it restores to, and is null for
 * a file that is not in the trash. Its name and null folder alone would name
 * whatever live file of that name sits at the top of the library.
 */
export async function queryFileStackKey(
  db: DatabaseAdapter,
  id: string,
): Promise<{ name: string; directoryId: string | null; trashedFrom: string | null } | null> {
  return db.getFirstAsync<{ name: string; directoryId: string | null; trashedFrom: string | null }>(
    `SELECT name, directoryId, ${TRASHED_FROM_OR_NULL} AS trashedFrom FROM files WHERE id = ?`,
    id,
  )
}

export async function updateFile(
  db: DatabaseAdapter,
  update: FileUpdate,
  options: {
    updatedAt: UpdatedAtWrite
    skipCurrentRecalc?: boolean
  },
): Promise<void> {
  await db.withTransactionAsync(async (tx) => {
    const { id } = update
    const assignments: Record<string, string | number | boolean | null> = {}
    const updatableFields: (keyof Omit<FileRecordRow, 'tags' | 'updatedAt' | 'hash'>)[] = [
      'name',
      'type',
      'kind',
      'size',
      'createdAt',
      'thumbForId',
      'thumbSize',
      'mediaAssetId',
      'trashedAt',
      'deletedAt',
      'lostReason',
    ]
    for (const field of updatableFields) {
      const value = update[field]
      if (value === undefined) {
        continue
      }
      assignments[field] = value
    }

    if (update.name !== undefined) {
      assignments.nameSortKey = naturalSortKey(update.name)
    }

    const { updatedAt } = options
    if (updatedAt !== 'preserve' && updatedAt !== 'bump') {
      assignments.updatedAt = updatedAt === 'now' ? Date.now() : updatedAt
    }

    // A written updatedAt can make a non-current row its group's newest, so currency follows it.
    const needsRecalc =
      !options.skipCurrentRecalc &&
      (update.name !== undefined ||
        update.trashedAt !== undefined ||
        update.deletedAt !== undefined ||
        updatedAt !== 'preserve')

    let oldRow: { name: string; directoryId: string | null } | null = null
    if (needsRecalc) {
      oldRow = await tx.getFirstAsync<{
        name: string
        directoryId: string | null
      }>('SELECT name, directoryId FROM files WHERE id = ?', id)
    }

    await sql.update(tx, 'files', assignments, { id })
    if (updatedAt === 'bump') {
      // max(): a row can carry a clock from another device that runs ahead of
      // this one, and a plain stamp would move it backwards. +1 breaks a
      // same-ms tie.
      await tx.runAsync(
        'UPDATE files SET updatedAt = max(?, updatedAt + 1) WHERE id = ?',
        Date.now(),
        id,
      )
    }
    // Flag the file's objects so sync-up pushes the edit.
    await flagObjectsForFiles(tx, [id])

    if (oldRow) {
      await recalculateCurrentForGroup(tx, oldRow.name, oldRow.directoryId)
      if (update.name !== undefined && update.name !== oldRow.name) {
        await recalculateCurrentForGroup(tx, update.name, oldRow.directoryId)
      }
    }
  })
}

export async function deleteFileById(db: DatabaseAdapter, id: string): Promise<void> {
  await sql.del(db, 'files', { id })
}

export async function tombstoneFiles(
  db: DatabaseAdapter,
  fileIds: string[],
  now: number,
  opts?: { setNeedsSyncUp?: boolean },
): Promise<void> {
  if (fileIds.length === 0) return
  const ph = fileIds.map(() => '?').join(',')
  await db.runAsync(
    `UPDATE files SET deletedAt = ?, trashedAt = COALESCE(trashedAt, ?), updatedAt = ?
     WHERE id IN (${ph}) AND deletedAt IS NULL`,
    now,
    now,
    now,
    ...fileIds,
  )
  // Flag the objects so sync-up deletes them remotely. Sync-down passes
  // setNeedsSyncUp:false — the delete is already remote.
  if (opts?.setNeedsSyncUp !== false) {
    await flagObjectsForFiles(db, fileIds)
  }
}

export async function deleteThumbnailsByFileId(
  db: DatabaseAdapter,
  thumbForId: string,
): Promise<void> {
  await sql.del(db, 'files', { thumbForId })
}

export async function deleteFileAndThumbnails(db: DatabaseAdapter, id: string): Promise<void> {
  await db.withTransactionAsync(async (tx) => {
    const row = await tx.getFirstAsync<{
      name: string
      directoryId: string | null
      kind: string
    }>('SELECT name, directoryId, kind FROM files WHERE id = ?', id)
    await sql.del(tx, 'files', { thumbForId: id })
    await sql.del(tx, 'files', { id })
    if (row?.kind === 'file') {
      await recalculateCurrentForGroup(tx, row.name, row.directoryId)
    }
  })
}

export async function deleteFilesAndThumbnails(db: DatabaseAdapter, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  const ph = ids.map(() => '?').join(',')
  await db.withTransactionAsync(async (tx) => {
    const rows = await tx.getAllAsync<{
      name: string
      directoryId: string | null
    }>(`SELECT DISTINCT name, directoryId FROM files WHERE id IN (${ph}) AND kind = 'file'`, ...ids)
    await tx.runAsync(`DELETE FROM files WHERE thumbForId IN (${ph})`, ...ids)
    await tx.runAsync(`DELETE FROM files WHERE id IN (${ph})`, ...ids)
    await recalculateCurrentForGroups(tx, rows)
  })
}

export async function deleteAllFiles(db: DatabaseAdapter): Promise<void> {
  await sql.del(db, 'files')
}

export async function readFile(db: DatabaseAdapter, id: string): Promise<FileRecord | null> {
  const row = await queryFileById(db, id)
  if (!row) return null
  const objects = await queryObjectRefsForFile(db, id)
  return transformRow(row, objects)
}

export async function readFileWithObjects(
  db: DatabaseAdapter,
  id: string,
): Promise<(FileRecordRow & { objects: Record<string, LocalObject> }) | null> {
  const row = await queryFileById(db, id)
  if (!row) return null
  const objects = await queryObjectsForFile(db, id)
  return transformRow(row, objects)
}

export async function readFileByObjectId(
  db: DatabaseAdapter,
  objectId: string,
  indexerURL: string,
): Promise<FileRecord | null> {
  const row = await queryFileByObjectId(db, objectId, indexerURL)
  if (!row) return null
  const objects = await queryObjectRefsForFile(db, row.id)
  return transformRow(row, objects)
}

export async function readFileByContentHash(
  db: DatabaseAdapter,
  hash: ContentHash,
): Promise<FileRecord | null> {
  const row = await queryFileByContentHash(db, hash)
  if (!row) return null
  const objects = await queryObjectRefsForFile(db, row.id)
  return transformRow(row, objects)
}

export async function readCurrentFilesByNamesInDirectory(
  db: DatabaseAdapter,
  names: string[],
  directoryId: string | null,
): Promise<FileRecord[]> {
  const rows = await queryCurrentFilesByNamesInDirectory(db, names, directoryId)
  return rows.map((row) => transformRow(row))
}

export async function readFilesByContentHashes(
  db: DatabaseAdapter,
  contentHashes: ContentHash[],
): Promise<FileRecord[]> {
  const rows = await queryFilesByContentHashes(db, contentHashes)
  return rows.map((row) => transformRow(row))
}

export async function queryLocalOnlyFiles(
  db: DatabaseAdapter,
  indexerURL: string,
  opts: {
    limit?: number
    order?: 'ASC' | 'DESC'
    excludeIds?: string[]
  } = {},
): Promise<FileRecord[]> {
  return queryFiles(db, {
    limit: opts.limit,
    order: opts.order ?? 'ASC',
    pinned: { indexerURL, isPinned: false },
    fileExistsLocally: true,
    excludeIds: opts.excludeIds,
    includeThumbnails: true,
    includeOldVersions: true,
  })
}

export async function createFileWithLocalObject(
  db: DatabaseAdapter,
  record: Omit<FileRecord, 'objects'>,
  localObject: LocalObject,
  opts?: { directoryId?: string | null },
): Promise<void> {
  await db.withTransactionAsync(async (tx) => {
    await insertFile(tx, record, { directoryId: opts?.directoryId })
    await insertObject(tx, localObject)
  })
}

export async function updateFileWithLocalObject(
  db: DatabaseAdapter,
  update: FileUpdate,
  localObject: LocalObject,
  options: { updatedAt: UpdatedAtWrite },
): Promise<void> {
  await db.withTransactionAsync(async (tx) => {
    await updateFile(tx, update, options)
    await insertObject(tx, localObject)
  })
}

export async function queryLostFileCount(db: DatabaseAdapter, indexerURL: string): Promise<number> {
  const row = await db.getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) as count FROM files f
     WHERE ${buildRecordFilter('f')}
     AND (
       (NOT EXISTS (SELECT 1 FROM objects s WHERE s.fileId = f.id AND s.indexerURL = ?)
        AND NOT EXISTS (SELECT 1 FROM fs fsMeta WHERE fsMeta.fileId = f.id))
       OR f.lostReason IS NOT NULL
     )`,
    indexerURL,
  )
  return row?.count ?? 0
}

export async function queryLostFileStats(
  db: DatabaseAdapter,
  indexerURL: string,
): Promise<{ count: number; totalBytes: number }> {
  const row = await db.getFirstAsync<{ count: number; totalBytes: number }>(
    `SELECT COUNT(*) as count, COALESCE(SUM(size), 0) as totalBytes FROM files f
     WHERE ${buildRecordFilter('f')}
     AND (
       (NOT EXISTS (SELECT 1 FROM objects s WHERE s.fileId = f.id AND s.indexerURL = ?)
        AND NOT EXISTS (SELECT 1 FROM fs fsMeta WHERE fsMeta.fileId = f.id))
       OR f.lostReason IS NOT NULL
     )`,
    indexerURL,
  )
  return { count: row?.count ?? 0, totalBytes: row?.totalBytes ?? 0 }
}

export async function queryLostFiles(
  db: DatabaseAdapter,
  indexerURL: string,
): Promise<FileRecordRow[]> {
  return db.getAllAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS} FROM files f
     WHERE ${buildRecordFilter('f')}
     AND (
       f.lostReason IS NOT NULL
       OR (NOT EXISTS (SELECT 1 FROM objects s WHERE s.fileId = f.id AND s.indexerURL = ?)
           AND NOT EXISTS (SELECT 1 FROM fs fsMeta WHERE fsMeta.fileId = f.id))
     )
     ORDER BY f.addedAt DESC`,
    indexerURL,
  )
}

export async function queryLocalFileCount(
  db: DatabaseAdapter,
  indexerURL: string,
  localOnly: boolean,
): Promise<number> {
  return queryFileCount(db, {
    order: 'ASC',
    pinned: { indexerURL, isPinned: !localOnly },
    fileExistsLocally: true,
    includeThumbnails: true,
    includeOldVersions: true,
  })
}

export async function queryLocalFileStats(
  db: DatabaseAdapter,
  indexerURL: string,
  localOnly: boolean,
): Promise<{ count: number; totalBytes: number }> {
  return queryFileStats(db, {
    order: 'ASC',
    pinned: { indexerURL, isPinned: !localOnly },
    fileExistsLocally: true,
    includeThumbnails: true,
    includeOldVersions: true,
  })
}

export async function readFilesByIds(db: DatabaseAdapter, ids: string[]): Promise<FileRecord[]> {
  if (ids.length === 0) return []

  const byId: Map<string, FileRecordRow> = new Map()
  const objectsById: Map<string, LocalObjectRef[]> = new Map()

  const ph = ids.map(() => '?').join(',')
  const joined = await db.getAllAsync<
    FileRecordRow &
      LocalObjectRefRow & {
        objectId: string
        objectCreatedAt: number
        objectUpdatedAt: number
      }
  >(
    `SELECT ${FILE_ROW_COLUMNS_F},
            o.fileId as fileId, o.indexerURL as indexerURL, o.id as objectId,
            o.createdAt as objectCreatedAt, o.updatedAt as objectUpdatedAt
     FROM files f
     LEFT JOIN objects o ON o.fileId = f.id
     WHERE f.id IN (${ph})`,
    ...ids,
  )

  for (const r of joined) {
    if (!byId.has(r.id)) {
      byId.set(r.id, r)
    }
    if (r.fileId && r.indexerURL) {
      const arr = objectsById.get(r.id) || []
      arr.push(
        localObjectRefFromStorageRow({
          ...r,
          id: r.objectId,
          createdAt: r.objectCreatedAt,
          updatedAt: r.objectUpdatedAt,
        }),
      )
      objectsById.set(r.id, arr)
    }
  }

  return Array.from(byId.values()).map((row) => {
    return transformRow(row, objectsById.get(row.id))
  })
}

export async function insertManyFiles(
  db: DatabaseAdapter,
  records: Omit<FileRecord, 'objects'>[],
  options?: sql.InsertOptions & {
    skipCurrentRecalc?: boolean
    directoryId?: string | null
  },
): Promise<void> {
  if (records.length === 0) return
  await db.withTransactionAsync(async (tx) => {
    const directoryId = options?.directoryId ?? null
    await sql.insertMany(
      tx,
      'files',
      records.map((r) => ({
        id: r.id,
        name: r.name,
        nameSortKey: naturalSortKey(r.name),
        directoryId,
        size: r.size,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        type: r.type,
        kind: r.kind,
        mediaAssetId: r.mediaAssetId,
        hash: r.hash,
        addedAt: r.addedAt,
        thumbForId: r.thumbForId,
        thumbSize: r.thumbSize,
        trashedAt: r.trashedAt,
        deletedAt: r.deletedAt,
        lostReason: r.lostReason,
      })),
      options,
    )
    if (options?.skipCurrentRecalc) return
    const fileIds = records.filter((r) => r.kind === 'file').map((r) => r.id)
    if (fileIds.length > 0) {
      const ph = fileIds.map(() => '?').join(',')
      const groups = await tx.getAllAsync<{
        name: string
        directoryId: string | null
      }>(
        `SELECT DISTINCT name, directoryId FROM files WHERE id IN (${ph}) AND kind = 'file'`,
        ...fileIds,
      )
      await recalculateCurrentForGroups(tx, groups)
    }
  })
}

const FILE_UPSERT_UPDATE_COLUMNS = [
  'name',
  'nameSortKey',
  'size',
  'type',
  'kind',
  'hash',
  'createdAt',
  'updatedAt',
  'thumbForId',
  'thumbSize',
  'trashedAt',
]

// Sync-down ingest for remote-originated file rows. The dirty flag is on objects,
// so this doesn't touch sync-up state.
export async function upsertManyFiles(
  db: DatabaseAdapter,
  records: Omit<FileRecord, 'objects'>[],
  options?: {
    skipCurrentRecalc?: boolean
    /**
     * directoryId for rows this call creates. Ingest resolves directories
     * first and carries the id in the insert, so creation never looks like a
     * move out of root to the departure trigger; a conflicting existing row
     * ignores it, since directoryId is not an upsert update column and real
     * moves go through the directory-sync path.
     */
    directoryIdByFileId?: Map<string, string>
  },
): Promise<void> {
  if (records.length === 0) return
  await db.withTransactionAsync(async (tx) => {
    const fileIds = records.filter((r) => r.kind === 'file').map((r) => r.id)
    // Read the groups these rows sit in before the upsert rewrites their names. The recalc below
    // sees only each row's new group, so a rename that carries the current row out of a group
    // leaves that group without one unless the vacated side is recomputed too.
    const preUpsertGroups = options?.skipCurrentRecalc ? [] : await queryNameDirGroups(tx, fileIds)
    await sql.upsertMany(
      tx,
      'files',
      records.map((r) => ({
        id: r.id,
        name: r.name,
        nameSortKey: naturalSortKey(r.name),
        size: r.size,
        type: r.type,
        kind: r.kind,
        hash: r.hash,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        mediaAssetId: r.mediaAssetId,
        addedAt: r.addedAt,
        thumbForId: r.thumbForId,
        thumbSize: r.thumbSize,
        trashedAt: r.trashedAt,
        deletedAt: r.deletedAt,
        lostReason: r.lostReason,
        ...(options?.directoryIdByFileId
          ? { directoryId: options.directoryIdByFileId.get(r.id) ?? null }
          : {}),
      })),
      {
        conflictColumn: 'id',
        updateColumns: FILE_UPSERT_UPDATE_COLUMNS,
      },
    )
    if (options?.skipCurrentRecalc) return
    if (fileIds.length > 0) {
      const groups = await queryNameDirGroups(tx, fileIds)
      await recalculateCurrentForGroups(tx, [...groups, ...preUpsertGroups])
    }
  })
}

export async function updateManyFiles(
  db: DatabaseAdapter,
  updates: FileUpdate[],
  options: {
    updatedAt: UpdatedAtWrite
    skipCurrentRecalc?: boolean
  },
): Promise<void> {
  if (updates.length === 0) return
  await db.withTransactionAsync(async (tx) => {
    for (const update of updates) {
      await updateFile(tx, update, options)
    }
  })
}

export async function deleteManyFilesByIds(db: DatabaseAdapter, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  const ph = ids.map(() => '?').join(',')
  await db.withTransactionAsync(async (tx) => {
    const groups = await tx.getAllAsync<{
      name: string
      directoryId: string | null
    }>(`SELECT DISTINCT name, directoryId FROM files WHERE id IN (${ph}) AND kind = 'file'`, ...ids)
    await tx.runAsync(`DELETE FROM files WHERE id IN (${ph})`, ...ids)
    await recalculateCurrentForGroups(tx, groups)
  })
}

export async function queryFileByName(
  db: DatabaseAdapter,
  name: string,
): Promise<FileRecordRow | null> {
  return db.getFirstAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS}
     FROM files f WHERE f.name = ? AND ${buildRecordFilter('f')}
     ORDER BY f.updatedAt DESC, f.id DESC`,
    name,
  )
}

/** Extensions of the raw photo formats built on TIFF, whose bytes read as TIFF. */
/**
 * Live files stored as TIFF whose name gives a raw format built on TIFF, each
 * with that raw type.
 */
export async function readRawPhotosStoredAsTiff(
  db: DatabaseAdapter,
): Promise<{ id: string; type: string }[]> {
  // INDEXED BY: without table statistics, which a device may not have, the
  // planner walks every file through idx_files_kind. The type index keeps the
  // read to TIFF rows, and forcing it errors loudly if the index is dropped.
  const rows = await db.getAllAsync<{ id: string; name: string }>(
    `SELECT id, name FROM files INDEXED BY idx_files_fileType
     WHERE type = 'image/tiff' AND kind = 'file' AND deletedAt IS NULL`,
  )
  return rows.flatMap((row) => {
    const type = getMimeTypeFromExtension(row.name)
    return type && refinesContainer('image/tiff', type) ? [{ id: row.id, type }] : []
  })
}

export async function readFileByName(
  db: DatabaseAdapter,
  name: string,
): Promise<FileRecord | null> {
  const row = await queryFileByName(db, name)
  if (!row) return null
  const objects = await queryObjectRefsForFile(db, row.id)
  return transformRow(row, objects)
}

export async function readFileByNameInUnfiled(
  db: DatabaseAdapter,
  name: string,
): Promise<FileRecord | null> {
  const row = await db.getFirstAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS}
     FROM files f
     WHERE f.name = ? AND f.directoryId IS NULL AND ${buildRecordFilter('f')}
     ORDER BY f.updatedAt DESC, f.id DESC
     LIMIT 1`,
    name,
  )
  if (!row) return null
  const objects = await queryObjectRefsForFile(db, row.id)
  return transformRow(row, objects)
}

/**
 * Whether `id` is an older version that no other device can have seen and no
 * share link names, so deleting it loses nothing beyond its local copy. It has
 * no object on any indexer and a local copy here, which together mean it was
 * made on this device: a version from another device reaches this one only
 * through its object. Its thumbnails have no object either: the thumbnail
 * scanner makes them while the version is current and has a local copy, and
 * they can upload before it does. A share link names its files by version, and a
 * snapshot link waits for this version's upload.
 */
export async function queryUnsentOlderVersion(db: DatabaseAdapter, id: string): Promise<boolean> {
  const row = await db.getFirstAsync<{ id: string }>(
    `SELECT f.id FROM files f
     WHERE f.id = ? AND f.kind = 'file' AND f.current = 0
       AND f.trashedAt IS NULL AND f.deletedAt IS NULL
       AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.fileId = f.id)
       AND NOT EXISTS (
         SELECT 1 FROM files t JOIN objects o ON o.fileId = t.id WHERE t.thumbForId = f.id)
       AND EXISTS (SELECT 1 FROM fs fsMeta WHERE fsMeta.fileId = f.id)
       AND NOT EXISTS (SELECT 1 FROM share_link_files s WHERE s.fileId = f.id)`,
    id,
  )
  return row !== null
}

/**
 * Deletes `id`, as `tombstoneFilesAndThumbnails` does, only while
 * `queryUnsentOlderVersion` holds for it, and returns whether it did. Both
 * run in one transaction, so a share link row or an object recorded after a
 * separate check could not be deleted along with the version. Removing its
 * bytes and its thumbnails' is left to the caller.
 */
export async function tombstoneUnsentOlderVersion(
  db: DatabaseAdapter,
  id: string,
): Promise<boolean> {
  return sql.transaction(db, async (tx) => {
    if (!(await queryUnsentOlderVersion(tx, id))) return false
    await tombstoneFilesAndThumbnails(tx, [id])
    return true
  })
}

/**
 * Inserts a thumbnail row only while the file it is for is live, and
 * returns whether it did. The thumbnail scanner makes a thumbnail long after
 * it reads the file, and the uploader takes a thumbnail by the thumbnail's
 * own trash and delete times, so one recorded for a file trashed or deleted
 * meanwhile would upload. Deleting a file marks its thumbnail rows in the
 * same transaction, so checking the parent in this one leaves no gap.
 */
export async function insertThumbnailForLiveFile(
  db: DatabaseAdapter,
  thumbnail: Omit<FileRecord, 'objects'> & { thumbForId: string },
): Promise<boolean> {
  return sql.transaction(db, async (tx) => {
    const parent = await tx.getFirstAsync<{ id: string }>(
      `SELECT id FROM files WHERE id = ? AND trashedAt IS NULL AND deletedAt IS NULL`,
      thumbnail.thumbForId,
    )
    if (!parent) return false
    await insertFile(tx, thumbnail)
    return true
  })
}

export async function queryUnuploadedFileCount(db: DatabaseAdapter): Promise<number> {
  const row = await db.getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) as count FROM files f
     WHERE ${buildRecordFilter('f', { includeOldVersions: true })}
       AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.fileId = f.id)
       AND EXISTS (SELECT 1 FROM fs fsMeta WHERE fsMeta.fileId = f.id)`,
  )
  return row?.count ?? 0
}

/**
 * Total bytes of unuploaded local files. Drives the paced import throttle:
 * background-source copies defer when this pending-local total is high, and
 * the same total is subtracted from device free space. Same predicate as
 * `queryUnuploadedFileCount`. Older versions count, since the uploader sends
 * those too. The fs EXISTS clause keeps the throttle honest: a file whose
 * local bytes are gone (lost before upload) can never drain, so counting it
 * would pace imports against a backlog that never shrinks.
 */
export async function queryUnuploadedFileBytes(db: DatabaseAdapter): Promise<number> {
  const row = await db.getFirstAsync<{ totalBytes: number }>(
    `SELECT COALESCE(SUM(f.size), 0) as totalBytes FROM files f
     WHERE ${buildRecordFilter('f', { includeOldVersions: true })}
       AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.fileId = f.id)
       AND EXISTS (SELECT 1 FROM fs fsMeta WHERE fsMeta.fileId = f.id)`,
  )
  return row?.totalBytes ?? 0
}

export async function queryUnuploadedFiles(
  db: DatabaseAdapter,
): Promise<{ id: string; name: string; type: string; size: number }[]> {
  return db.getAllAsync<{
    id: string
    name: string
    type: string
    size: number
  }>(
    `SELECT f.id, f.name, f.type, f.size FROM files f
     WHERE ${buildRecordFilter('f')}
       AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.fileId = f.id)
     ORDER BY f.addedAt DESC`,
  )
}

export async function queryActiveFileSummaries(
  db: DatabaseAdapter,
): Promise<{ id: string; kind: string; type: string; size: number }[]> {
  return db.getAllAsync<{
    id: string
    kind: string
    type: string
    size: number
  }>(`SELECT f.id, f.kind, f.type, f.size FROM files f WHERE ${buildRecordFilter('f')}`)
}

export async function queryUploadedFileIds(
  db: DatabaseAdapter,
  indexerURL: string,
): Promise<string[]> {
  const rows = await db.getAllAsync<{ fileId: string }>(
    'SELECT DISTINCT fileId FROM objects WHERE indexerURL = ?',
    indexerURL,
  )
  return rows.map((r) => r.fileId)
}

// A file is lost against `indexerURL` when it has no object there, but deleting the row cascades
// away its object rows on every other indexer too, so only files with no object anywhere are
// deleted.
export async function deleteLostFilesAndThumbnails(
  db: DatabaseAdapter,
  indexerURL: string,
): Promise<number> {
  return sql.processInBatches<{ id: string }>(
    db,
    `SELECT f.id FROM files f
     WHERE f.kind = 'file' AND ${buildRecordFilter('f', { includeOldVersions: true })}
     AND (
       (NOT EXISTS (SELECT 1 FROM objects s WHERE s.fileId = f.id AND s.indexerURL = ?)
        AND NOT EXISTS (SELECT 1 FROM fs fsMeta WHERE fsMeta.fileId = f.id))
       OR f.lostReason IS NOT NULL
     )
     AND NOT EXISTS (SELECT 1 FROM objects anyIdx WHERE anyIdx.fileId = f.id)`,
    [indexerURL],
    500,
    async (rows) => {
      await deleteFilesAndThumbnails(
        db,
        rows.map((r) => r.id),
      )
    },
  )
}

export async function queryFileVersions(
  db: DatabaseAdapter,
  name: string,
  directoryId: string | null,
): Promise<FileRecordRow[]> {
  if (directoryId === null) {
    return db.getAllAsync<FileRecordRow>(
      `SELECT ${FILE_ROW_COLUMNS}
       FROM files
       WHERE name = ?
         AND directoryId IS NULL
         AND kind = 'file'
         AND trashedAt IS NULL AND deletedAt IS NULL
       ORDER BY updatedAt DESC, id DESC`,
      name,
    )
  }
  return db.getAllAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS}
     FROM files
     WHERE name = ?
       AND directoryId = ?
       AND kind = 'file'
       AND trashedAt IS NULL AND deletedAt IS NULL
     ORDER BY updatedAt DESC, id DESC`,
    name,
    directoryId,
  )
}

/** The newest live version of a stack, the row `queryFileVersions` lists first. */
export async function queryCurrentFileVersion(
  db: DatabaseAdapter,
  name: string,
  directoryId: string | null,
): Promise<FileRecordRow | null> {
  if (directoryId === null) {
    return db.getFirstAsync<FileRecordRow>(
      `SELECT ${FILE_ROW_COLUMNS}
       FROM files
       WHERE name = ?
         AND directoryId IS NULL
         AND kind = 'file'
         AND trashedAt IS NULL AND deletedAt IS NULL
       ORDER BY updatedAt DESC, id DESC
       LIMIT 1`,
      name,
    )
  }
  return db.getFirstAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS}
     FROM files
     WHERE name = ?
       AND directoryId = ?
       AND kind = 'file'
       AND trashedAt IS NULL AND deletedAt IS NULL
     ORDER BY updatedAt DESC, id DESC
     LIMIT 1`,
    name,
    directoryId,
  )
}

/** The current version of the stack `stackId` names, or null when none is live. */
export async function queryCurrentVersionOfStack(
  db: DatabaseAdapter,
  stackId: string,
): Promise<FileRecordRow | null> {
  return db.getFirstAsync<FileRecordRow>(
    `SELECT ${FILE_ROW_COLUMNS}
     FROM files
     WHERE stackId = ? AND kind = 'file' AND trashedAt IS NULL AND deletedAt IS NULL
     ORDER BY updatedAt DESC, id DESC
     LIMIT 1`,
    stackId,
  )
}

/**
 * Gives every version of a file, newest first, the name and folder `to`, and
 * staggered, strictly descending updatedAt values that start no lower than
 * `at` and keep each version above its own stamp, so ordering is preserved
 * and no row's clock moves backwards. Flags the versions for sync-up. The
 * caller recalculates the stack's current row.
 *
 * `keepSaved` keeps the stamp each row had before, as `restampTo` does. It is
 * for a move that is recorded, which another device's older version of the
 * file follows when it arrives and is then placed among these by when each
 * was saved. A move that is not recorded is a write like any other, so a
 * version another device saved before it stays under the file it moved.
 */
export async function writeRelocation(
  tx: DatabaseAdapter,
  versions: { id: string; updatedAt: number }[],
  to: { name: string; directoryId: string | null },
  at: number,
  opts: { keepSaved?: boolean } = {},
): Promise<void> {
  // Version i takes base - i, so base clears each version's stamp plus its
  // place and goes no higher.
  let base = at
  for (let i = 0; i < versions.length; i++) {
    base = Math.max(base, versions[i].updatedAt + i + 1)
  }
  await tx.runAsync(
    `UPDATE files SET name = ?, nameSortKey = ?, directoryId = ?,
       ${opts.keepSaved ? restampTo('? - j.key', '?') : 'updatedAt = ? - j.key'}
     FROM json_each(?) j WHERE files.id = j.value`,
    to.name,
    naturalSortKey(to.name),
    to.directoryId,
    ...(opts.keepSaved ? [at, base, base] : [base]),
    JSON.stringify(versions.map((v) => v.id)),
  )
  await flagObjectsForFiles(
    tx,
    versions.map((v) => v.id),
  )
}

/**
 * Renames and moves all versions of a file (all records sharing its name and
 * folder) in one write, and returns their ids. Stamped as `writeRelocation`
 * stamps them, from the wall clock. Rows can carry a future stamp (sync-down
 * stores the other device's clock, a provider write bumps past it), and a raw
 * now would move such a row backwards and lose the sync race to the state it
 * replaced.
 */
export async function relocateAllFileVersions(
  db: DatabaseAdapter,
  currentName: string,
  directoryId: string | null,
  to: { name: string; directoryId: string | null },
): Promise<string[]> {
  return sql.transaction(db, async (tx) => {
    const versions = await queryFileVersions(tx, currentName, directoryId)
    if (versions.length === 0) return []
    await writeRelocation(tx, versions, to, Date.now())
    // The new name may already hold a file in the folder, and until this runs
    // both stacks keep a current row.
    await recalculateCurrentForGroup(tx, to.name, to.directoryId)
    return versions.map((v) => v.id)
  })
}

/**
 * Moves every version of each given file's stack to a new directory in a single
 * transaction. Each id identifies its stack by (name, directoryId); all versions
 * sharing that identity move together, so a bulk move can never split a version
 * history, the same whole-stack guarantee as relocateAllFileVersions, batched over
 * the distinct stacks the ids belong to.
 *
 * One null-safe join fetches every version of every selected stack at once (no
 * SELECT-per-stack), and `current` is recomputed for all affected groups in one
 * bulk pass — both inside the transaction. Versions are stamped with strictly-
 * decreasing updatedAt in a single global newest-first order, so each stack keeps
 * its internal ordering and a same-name merge deterministically makes the
 * globally-newest version current.
 */
export async function moveFilesAllVersions(
  db: DatabaseAdapter,
  fileIds: string[],
  toDirectoryId: string | null,
): Promise<string[]> {
  if (fileIds.length === 0) return []
  const ph = fileIds.map(() => '?').join(',')
  return sql.transaction(db, async (tx) => {
    // Every active version of every selected stack, newest-first, in one query.
    // `f.directoryId IS g.directoryId` is null-safe, so unfiled stacks match too.
    // A selected id trashed since it was picked selects nothing: a trashed row
    // is in no folder, so its name would pick a live file at the root.
    const versions = await tx.getAllAsync<{ id: string; updatedAt: number }>(
      `SELECT f.id, f.updatedAt FROM files f
       JOIN (SELECT DISTINCT name, directoryId FROM files WHERE id IN (${ph}) AND ${LIVE_FILE}) g
         ON f.name = g.name AND f.directoryId IS g.directoryId
       WHERE f.kind = 'file' AND f.trashedAt IS NULL AND f.deletedAt IS NULL
       ORDER BY f.updatedAt DESC, f.id DESC`,
      ...fileIds,
    )
    // Monotonic for the same reason as relocateAllFileVersions: a raw now would
    // move a future-clocked row backwards and lose the sync race.
    const movedIds: string[] = []
    let stamp =
      versions.length === 0
        ? Date.now()
        : Math.max(Date.now(), versions[0].updatedAt + versions.length)
    for (const v of versions) {
      await tx.runAsync(
        'UPDATE files SET directoryId = ?, updatedAt = ? WHERE id = ?',
        toDirectoryId,
        stamp--,
        v.id,
      )
      movedIds.push(v.id)
    }
    // The directory change must propagate to the indexer, so mark the moved
    // files' objects dirty for sync-up.
    await flagObjectsForFiles(tx, movedIds)
    // The moved rows now all sit in toDirectoryId; recompute current per
    // destination group in a single bulk pass (handles merges by name+dir).
    await recalculateCurrentForFileIds(tx, movedIds)
    return movedIds
  })
}

export async function trashAllFileVersions(
  db: DatabaseAdapter,
  name: string,
  directoryId: string | null,
  opts?: { keepFolder?: boolean },
): Promise<string[]> {
  return sql.transaction(db, async (tx) => {
    const versions = await queryFileVersions(tx, name, directoryId)
    if (versions.length === 0) return []
    const ids = versions.map((v) => v.id)
    await trashFilesAndThumbnails(tx, ids, { keepFolders: opts?.keepFolder })
    return ids
  })
}

/**
 * Tombstones every version of a file's stack — sets deletedAt while keeping the
 * rows, per the tombstone invariant. Mirrors trashAllFileVersions so the whole
 * stack is tombstoned together rather than leaving older versions behind.
 */
export async function tombstoneAllFileVersions(
  db: DatabaseAdapter,
  name: string,
  directoryId: string | null,
): Promise<string[]> {
  return sql.transaction(db, async (tx) => {
    const versions = await queryFileVersions(tx, name, directoryId)
    if (versions.length === 0) return []
    const ids = versions.map((v) => v.id)
    await tombstoneFilesAndThumbnails(tx, ids)
    return ids
  })
}

/** Outcome of a finalize attempt; the scanner uses it to drive fs cleanup. */
export type FinalizeResult = { outcome: 'noop' } | { outcome: 'added' } | { outcome: 'duplicate' }

/**
 * Finalize one claimed import file: promote it into `files` under the same id,
 * so the copied bytes on disk need no move, or mark it a content `duplicate`.
 * Runs inside one transaction; fs side effects (byte cleanup for a duplicate)
 * and cache invalidation are the caller's job after it commits. An added file
 * keeps its copy's `usedAt:0`, evictable once uploaded; the eviction pass
 * requires an `objects` row, so a not-yet-uploaded file is never a victim.
 *
 * Every write here lands only if the row's claim token still matches, so a
 * finalize left over from a swept-then-reclaimed row mutates nothing and can
 * never double-finalize.
 */
export async function finalizeImportFile(
  db: DatabaseAdapter,
  id: string,
  token: string,
): Promise<FinalizeResult> {
  return sql.transaction(db, async (tx): Promise<FinalizeResult> => {
    // The row must still be this worker's active claim; the join pulls the
    // import's dedupByHash and pendingTags along in the same read.
    const row = await tx.getFirstAsync<{
      name: string
      type: string
      size: number
      hash: ContentHash | null
      createdAt: number
      updatedAt: number
      addedAt: number
      directoryId: string | null
      mediaAssetId: string | null
      dedupByHash: number
      pendingTags: string | null
    }>(
      `SELECT f.name AS name, f.type AS type, f.size AS size, f.hash AS hash,
              f.createdAt AS createdAt, f.updatedAt AS updatedAt, f.addedAt AS addedAt,
              f.directoryId AS directoryId, f.mediaAssetId AS mediaAssetId,
              i.dedupByHash AS dedupByHash, i.pendingTags AS pendingTags
       FROM import_files f
       JOIN imports i ON i.id = f.importId
       WHERE f.id = ? AND f.claimToken = ? AND f.state = 'active'`,
      id,
      token,
    )
    if (!row) return { outcome: 'noop' } // claim lost (swept and reclaimed), mutate nothing

    // Content dedup, only when the import opts in (dedupByHash=1: new-photos,
    // library-scan, and the migration's legacy import). A hit keeps the import_files row as `duplicate` and
    // inserts nothing into `files`.
    if (row.dedupByHash === 1 && row.hash) {
      const dupId = await queryFinalizedFileIdByContentHashInDirectory(
        tx,
        row.hash,
        row.directoryId,
      )
      if (dupId) {
        await markImportFileDuplicate(tx, id, token, 'duplicate-content')
        return { outcome: 'duplicate' }
      }
    }

    await insertFile(
      tx,
      {
        id,
        name: row.name,
        type: row.type,
        kind: 'file',
        size: row.size,
        hash: row.hash ?? '',
        mediaAssetId: row.mediaAssetId,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        addedAt: row.addedAt,
        thumbForId: undefined,
        thumbSize: undefined,
        trashedAt: null,
        deletedAt: null,
        lostReason: null,
      },
      { directoryId: row.directoryId, skipCurrentRecalc: true },
    )

    // pendingTags is a JSON array of tag names as the import was given them,
    // so each is put in the stored form here. Anything malformed is ignored.
    if (row.pendingTags) {
      let names: string[] = []
      try {
        const parsed = JSON.parse(row.pendingTags)
        if (Array.isArray(parsed)) names = parsed.filter((n): n is string => typeof n === 'string')
      } catch {}
      for (const name of names) {
        const tag = await getOrCreateTag(tx, normalizeName(name))
        await insertFileTag(tx, id, tag.id)
      }
    }

    // Recalculate current for the name+directory group, so a same-name import
    // becomes the newest version.
    await recalculateCurrentForGroup(tx, row.name, row.directoryId)

    await markImportFileAdded(tx, id, token)
    return { outcome: 'added' }
  })
}

/** One row of `queryRecentFiles`. The flags are SQLite booleans, 0 or 1. */
export type RecentFileRow = {
  id: string
  name: string
  type: string
  size: number
  /**
   * For a version another device added, when it uploaded it, or its createdAt
   * where that is later, and otherwise when it was added here.
   */
  addedAt: number
  directoryPath: string | null
  uploaded: number
  local: number
  lostReason: string | null
  /**
   * Another version of the file is live or in the trash, or a file of the same
   * name was trashed from the same folder after this version was added, so
   * this version reads as an edit.
   */
  updated: number
}

/**
 * The newest files added to this library, the current version of each,
 * newest first. A version another device added counts from when that device
 * uploaded it (`addedElsewhereAt`), not from when it reached this device, so a
 * device that syncs a full account later lists those files at their own times.
 * A saved edit is a new version, so an edited file comes back to the top.
 *
 * Uploaded means an object on `indexerURL`. An object left on an earlier
 * indexer is not a copy the current account can read.
 */
export async function queryRecentFiles(
  db: DatabaseAdapter,
  indexerURL: string,
  limit: number,
): Promise<RecentFileRow[]> {
  // SQLite reads a negative LIMIT as no limit, so a bad count would read the
  // whole library rather than fail.
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new Error(`The recent files limit must be a whole number, 0 or more, not ${limit}`)
  }
  // Older versions move to the trash a day after an edit replaces them, so
  // the version check counts the stack's trashed versions too, which stay in
  // the stack through a rename or move of the live file. Sync down gives an
  // older version that arrives already trashed a stackId of its own, so the
  // last check also matches a row trashed from this file's name and folder,
  // but only one trashed after this version was added. A file trashed whole
  // before a new file of the same name was added is not a version of it. The
  // hints keep both trash checks to one index seek per row listed.
  return db.getAllAsync<RecentFileRow>(
    `SELECT f.id, f.name, f.type, f.size, coalesce(f.addedElsewhereAt, f.addedAt) AS addedAt,
            f.lostReason,
            d.path AS directoryPath,
            EXISTS (SELECT 1 FROM objects o WHERE o.fileId = f.id AND o.indexerURL = ?) AS uploaded,
            EXISTS (SELECT 1 FROM fs WHERE fs.fileId = f.id) AS local,
            (EXISTS (SELECT 1 FROM files v
                     WHERE v.stackId = f.stackId AND v.id <> f.id
                       AND v.kind = 'file' AND v.trashedAt IS NULL AND v.deletedAt IS NULL)
             OR EXISTS (SELECT 1 FROM files v INDEXED BY idx_files_trashed_stack
                        WHERE v.stackId = f.stackId
                          AND v.kind = 'file' AND v.trashedAt IS NOT NULL AND v.deletedAt IS NULL)
             OR EXISTS (SELECT 1 FROM files v INDEXED BY idx_files_trashed_name
                        WHERE v.kind = 'file' AND v.trashedAt IS NOT NULL AND v.deletedAt IS NULL
                          AND v.name = f.name
                          AND coalesce(v.trashedFrom, '') = coalesce(d.path, '')
                          AND v.trashedAt > coalesce(f.addedElsewhereAt, f.addedAt))) AS updated
     FROM files f INDEXED BY idx_files_current_firstAdded
     LEFT JOIN directories d ON d.id = f.directoryId
     WHERE ${buildRecordFilter('f')}
     ORDER BY coalesce(f.addedElsewhereAt, f.addedAt) DESC, f.id DESC
     LIMIT ?`,
    indexerURL,
    limit,
  )
}

/**
 * Records, for files sync just brought to this device or updated, when the
 * device that added each one uploaded it: the creation time of its earliest
 * object on the indexer, or the file's `createdAt` where that is later, as it
 * is for a file saved from a share link, whose object can keep the sharer's
 * upload time. It is set only where that is earlier than the row's `addedAt`.
 * Called after the files' objects are written, and again when an older object
 * arrives. The time only ever moves earlier, so losing an object leaves it as
 * it is. A file whose objects are all later than its `addedAt` was added here
 * and keeps a null `addedElsewhereAt`.
 */
export async function recordAddedElsewhere(db: DatabaseAdapter, fileIds: string[]): Promise<void> {
  if (fileIds.length === 0) return
  await db.runAsync(
    `UPDATE files
     SET addedElsewhereAt =
           max(createdAt, (SELECT min(o.createdAt) FROM objects o WHERE o.fileId = files.id))
     WHERE id IN (SELECT value FROM json_each(?))
       AND coalesce(addedElsewhereAt, addedAt) >
           max(createdAt, (SELECT min(o.createdAt) FROM objects o WHERE o.fileId = files.id))`,
    JSON.stringify(fileIds),
  )
}
