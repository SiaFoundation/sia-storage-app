import type { DatabaseAdapter } from '../../adapters/db'
import { ThumbSizes } from '../../types/files'
import * as sql from '../sql'

export type FsMetaRow = {
  fileId: string
  size: number
  addedAt: number
  usedAt: number
}

/*
 * Whether fs holds at most FEW_LOCAL_COPIES rows. A query for files with a
 * local copy can start from fs, reading every copy, or walk files and check
 * each row for one, reading the whole library. Starting from fs is the cheap
 * end while there are few copies, and this caps what reading all of them
 * costs. Answering reads at most that many index entries.
 */
const FEW_LOCAL_COPIES = 10_000

export async function hasFewLocalCopies(db: DatabaseAdapter): Promise<boolean> {
  const past = await db.getFirstAsync(`SELECT 1 FROM fs LIMIT 1 OFFSET ${FEW_LOCAL_COPIES}`)
  return past === null
}

export async function readFsMeta(db: DatabaseAdapter, fileId: string): Promise<FsMetaRow | null> {
  return db.getFirstAsync<FsMetaRow>(
    'SELECT fileId, size, addedAt, usedAt FROM fs WHERE fileId = ?',
    fileId,
  )
}

export async function upsertFsMeta(db: DatabaseAdapter, row: FsMetaRow): Promise<void> {
  await sql.insert(
    db,
    'fs',
    {
      fileId: row.fileId,
      size: row.size,
      addedAt: row.addedAt,
      usedAt: row.usedAt,
    },
    { conflictClause: 'OR REPLACE' },
  )
}

/** Records a row only where the file has none, leaving an existing row as it is. */
export async function insertFsMetaIfAbsent(db: DatabaseAdapter, row: FsMetaRow): Promise<void> {
  await sql.insert(
    db,
    'fs',
    { fileId: row.fileId, size: row.size, addedAt: row.addedAt, usedAt: row.usedAt },
    { conflictClause: 'OR IGNORE' },
  )
}

export async function updateFsMetaUsedAt(
  db: DatabaseAdapter,
  fileId: string,
  usedAt: number = Date.now(),
): Promise<void> {
  await sql.update(db, 'fs', { usedAt }, { fileId })
}

export async function deleteFsMeta(db: DatabaseAdapter, fileId: string): Promise<void> {
  await sql.del(db, 'fs', { fileId })
}

export async function deleteManyFsMeta(db: DatabaseAdapter, fileIds: string[]): Promise<void> {
  if (fileIds.length === 0) return
  const ph = fileIds.map(() => '?').join(',')
  await db.runAsync(`DELETE FROM fs WHERE fileId IN (${ph})`, ...fileIds)
}

/**
 * Stored type of each live (non-tombstoned) file among `fileIds`. Lets the
 * orphan sweep tell bytes at a stale extension, which it must move, from
 * bytes nothing references, which it deletes.
 */
export async function queryLiveFileTypes(
  db: DatabaseAdapter,
  fileIds: string[],
): Promise<Map<string, string>> {
  if (fileIds.length === 0) return new Map()
  const rows = await db.getAllAsync<{ id: string; type: string }>(
    // CROSS JOIN makes SQLite read the ids first and look each one up by
    // primary key. With a plain JOIN it starts from the deletedAt index
    // instead, walking every live file and scanning the ids for each, so each
    // batch of the orphan scan costs time in proportion to the whole library.
    `SELECT files.id AS id, files.type AS type FROM json_each(?)
     CROSS JOIN files ON files.id = json_each.value
     WHERE files.deletedAt IS NULL`,
    JSON.stringify(fileIds),
  )
  return new Map(rows.map((r) => [r.id, r.type]))
}

/** One cached copy an eviction pass may remove. */
export type EvictionRow = { fileId: string; size: number; type: string; usedAt: number }

/**
 * Where a pass stopped reading. A pass advances it past every row it tried,
 * whether the removal succeeded or not, so a row whose removal keeps failing
 * is read once per pass instead of on every batch.
 */
export type EvictionCursor = { usedAt: number; fileId: string }

/** Keyset condition for rows ordered by (usedAt, fileId), with its parameters. */
function afterCursor(after: EvictionCursor | null): {
  clause: string
  params: (string | number)[]
} {
  if (!after) return { clause: '', params: [] }
  return {
    clause: 'AND (fs.usedAt, fs.fileId) > (?, ?)',
    params: [after.usedAt, after.fileId],
  }
}

// LRU pass: only current originals. Thumbnails are never evicted by LRU —
// regenerating a current thumb is wasted work and causes UI flicker. Non-
// current and trashed rows are handled by the dedicated pre-passes.
//
// This query and the trashed pre-pass query below require an object on
// `indexerURL`, the indexer the uploader targets. The uploader reads only local
// copies, so a file whose objects are all on another indexer would never reach
// the current one if its copy were evicted. A trashed file counts because a
// restore makes it current again.
export async function queryEvictionCandidates(
  db: DatabaseAdapter,
  indexerURL: string,
  thresholdUsedAt: number,
  after: EvictionCursor | null,
  limit: number,
  thumbnails?: { types: readonly string[]; addedBefore: number },
): Promise<EvictionRow[]> {
  const cursor = afterCursor(after)
  const thumbnailTypes = thumbnails?.types ?? []
  // Thumbnails are made from the local copy, so a copy evicted before they
  // exist leaves the file without them on every device. Waiting is bounded
  // by the copy's age, so a file whose thumbnail always fails still goes.
  const thumbnailClause =
    thumbnails && thumbnailTypes.length > 0
      ? `AND (
          f.type NOT IN (${thumbnailTypes.map(() => '?').join(',')})
          OR fs.addedAt <= ?
          OR (SELECT COUNT(DISTINCT t.thumbSize) FROM files t
              WHERE t.thumbForId = f.id AND t.thumbSize IN (${ThumbSizes.join(',')})) >= ${ThumbSizes.length}
        )`
      : ''
  const thumbnailParams =
    thumbnails && thumbnailTypes.length > 0 ? [...thumbnailTypes, thumbnails.addedBefore] : []
  return db.getAllAsync<EvictionRow>(
    `SELECT fs.fileId, fs.size, f.type, fs.usedAt FROM fs
     JOIN files f ON f.id = fs.fileId
     WHERE f.kind = 'file' AND f.current = 1
       AND f.trashedAt IS NULL AND f.deletedAt IS NULL
       AND fs.usedAt <= ?
       AND EXISTS (
         SELECT 1 FROM objects o WHERE o.fileId = fs.fileId AND o.indexerURL = ?
       )
       ${thumbnailClause}
       ${cursor.clause}
     ORDER BY fs.usedAt ASC, fs.fileId ASC
     LIMIT ?`,
    thresholdUsedAt,
    indexerURL,
    ...thumbnailParams,
    ...cursor.params,
    limit,
  )
}

// Non-current pass: superseded files (current=0) and the thumbnails that
// belong to them (matched via thumbForId). Current files' thumbs are never
// included here — only thumbs whose parent is itself non-current.
//
// An object on any indexer is enough. A superseded version already on an
// earlier indexer is not worth holding this copy for until the uploader sends
// it to the current one, which after an indexer switch is every such version.
export async function queryNonCurrentCachedFiles(
  db: DatabaseAdapter,
  thresholdUsedAt: number,
  after: EvictionCursor | null,
  limit: number,
): Promise<EvictionRow[]> {
  const cursor = afterCursor(after)
  return db.getAllAsync<EvictionRow>(
    `SELECT fs.fileId, fs.size, f.type, fs.usedAt FROM fs
     JOIN files f ON f.id = fs.fileId
     WHERE f.trashedAt IS NULL AND f.deletedAt IS NULL
       AND (
         (f.kind = 'file' AND f.current = 0)
         OR (f.kind = 'thumb' AND EXISTS (
           SELECT 1 FROM files o
           WHERE o.id = f.thumbForId
             AND o.kind = 'file'
             AND o.current = 0
             AND o.trashedAt IS NULL
             AND o.deletedAt IS NULL
         ))
       )
       AND fs.usedAt <= ?
       AND EXISTS (SELECT 1 FROM objects o WHERE o.fileId = fs.fileId)
       ${cursor.clause}
     ORDER BY fs.usedAt ASC, fs.fileId ASC
     LIMIT ?`,
    thresholdUsedAt,
    ...cursor.params,
    limit,
  )
}

/** Trashed pass. It has no age gate, and pages by (usedAt, fileId) like the other passes. */
export async function queryTrashedCachedFiles(
  db: DatabaseAdapter,
  indexerURL: string,
  after: EvictionCursor | null,
  limit: number,
): Promise<EvictionRow[]> {
  const cursor = afterCursor(after)
  return db.getAllAsync<EvictionRow>(
    `SELECT fs.fileId, fs.size, f.type, fs.usedAt FROM fs
     JOIN files f ON f.id = fs.fileId
     WHERE f.trashedAt IS NOT NULL
       AND f.deletedAt IS NULL
       AND EXISTS (SELECT 1 FROM objects o WHERE o.fileId = fs.fileId AND o.indexerURL = ?)
       ${cursor.clause}
     ORDER BY fs.usedAt ASC, fs.fileId ASC
     LIMIT ?`,
    indexerURL,
    ...cursor.params,
    limit,
  )
}

/** Which of `ids` still have an in-flight (pending/active) import_files row. */
export async function queryInFlightImportFileIds(
  db: DatabaseAdapter,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const ph = ids.map(() => '?').join(',')
  const rows = await db.getAllAsync<{ id: string }>(
    `SELECT id FROM import_files WHERE id IN (${ph}) AND state IN ('pending','active')`,
    ...ids,
  )
  return new Set(rows.map((r) => r.id))
}

/**
 * `writtenSince` spares any id whose fs row was added at or after it. A writer
 * that records a new file's bytes before its files row, as the thumbnail
 * generator does, leaves an fs row and no files row for a moment, and a scan
 * landing in that moment would delete a file about to exist.
 */
export async function queryOrphanedFileIds(
  db: DatabaseAdapter,
  fileIds: string[],
  opts?: { writtenSince?: number },
): Promise<Set<string>> {
  if (fileIds.length === 0) return new Set()
  // Bytes for a pending or active import sit on disk with no files row, including
  // the brief window between the claim-temp rename and the fs-meta upsert, so an id
  // backed by a non-terminal import_files row is never orphaned. A terminal row that
  // never became a file leaves no live files row either, so the second clause makes
  // those bytes reclaimable after a crash.
  const rows = await db.getAllAsync<{ fileId: string }>(
    `SELECT value AS fileId FROM json_each(?)
     WHERE NOT EXISTS (
       SELECT 1 FROM import_files
       WHERE import_files.id = value AND import_files.state IN ('pending','active')
     ) AND NOT EXISTS (
       SELECT 1 FROM fs WHERE fs.fileId = value AND fs.addedAt >= ?
     ) AND (
       NOT EXISTS (
         SELECT 1 FROM fs WHERE fs.fileId = value
       ) OR NOT EXISTS (
         SELECT 1 FROM files WHERE files.id = value AND files.deletedAt IS NULL
       )
     )`,
    JSON.stringify(fileIds),
    opts?.writtenSince ?? Number.MAX_SAFE_INTEGER,
  )
  return new Set(rows.map((r) => r.fileId))
}

/**
 * Bytes of the cached file copies no eviction pass can remove for want of a
 * backup it accepts, whatever their age: a current or trashed file with no
 * object on `indexerURL`, and a superseded version with no object on any
 * indexer. These are the passes' own object conditions, inverted. Thumbnails
 * are left out.
 */
export async function queryFsMetaNotBackedUpSize(
  db: DatabaseAdapter,
  indexerURL: string,
): Promise<number> {
  const result = await db.getFirstAsync<{ total: number }>(
    `SELECT COALESCE(SUM(fs.size), 0) AS total FROM fs
     JOIN files f ON f.id = fs.fileId
     WHERE f.kind = 'file' AND f.deletedAt IS NULL
       AND CASE
         WHEN f.current = 0 AND f.trashedAt IS NULL
           THEN NOT EXISTS (SELECT 1 FROM objects o WHERE o.fileId = fs.fileId)
         ELSE NOT EXISTS (
           SELECT 1 FROM objects o WHERE o.fileId = fs.fileId AND o.indexerURL = ?
         )
       END`,
    indexerURL,
  )
  return result?.total ?? 0
}

export async function queryFsMetaTotalSize(db: DatabaseAdapter): Promise<number> {
  const result = await db.getFirstAsync<{ total: number }>(
    'SELECT COALESCE(SUM(size), 0) AS total FROM fs',
  )
  return result?.total ?? 0
}
