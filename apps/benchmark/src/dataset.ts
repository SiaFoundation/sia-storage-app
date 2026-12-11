import type { DatabaseAdapter } from '@siastorage/core/adapters'
import * as sql from '@siastorage/core/db/sql'
import { naturalSortKey } from '@siastorage/core/lib/naturalSortKey'
import { objectColumns } from './objectRow'
import type { DatasetConfig, DatasetInfo, Row } from './types'

const TYPES = [
  'image/jpeg',
  'image/jpeg',
  'image/jpeg',
  'image/jpeg',
  'video/mp4',
  'video/mp4',
  'audio/mp3',
  'audio/mp3',
  'application/pdf',
  'text/plain',
]

const BATCH_SIZE = 10_000
const INDEXER_URL = 'https://bench.indexer'

type VersionGroup = { groups: number; versions: number }

function getVersionDistribution(scale: number): VersionGroup[] {
  return [
    { groups: 549_000, versions: 1 },
    { groups: 100_000, versions: 2 },
    { groups: 30_000, versions: 3 },
    { groups: 1_000, versions: 10 },
    { groups: 1_000, versions: 50 },
    { groups: 1_000, versions: 100 },
  ].map((d) => ({ ...d, groups: Math.round(d.groups * scale) }))
}

function getTotalRecords(dist: VersionGroup[]): number {
  return dist.reduce((sum, d) => sum + d.groups * d.versions, 0)
}

function getCurrentCount(dist: VersionGroup[]): number {
  return dist.reduce((sum, d) => sum + d.groups, 0)
}

export async function generateDataset(
  db: DatabaseAdapter,
  config: DatasetConfig,
): Promise<DatasetInfo> {
  const start = performance.now()
  const dist = getVersionDistribution(config.scale)
  const totalRecords = getTotalRecords(dist)
  // At least 50 so the sample and move-target directories exist below scale 1.
  const dirCount = Math.max(50, Math.round(50 * config.scale))
  const tagCount = 5

  console.log(
    `Generating dataset: ${totalRecords.toLocaleString()} records, ${getCurrentCount(dist).toLocaleString()} current files`,
  )

  console.log(`  Creating ${dirCount} directories...`)
  const dirIds: string[] = []
  for (let i = 0; i < dirCount; i++) {
    const id = `dir-${String(i).padStart(4, '0')}`
    const name = `folder-${String(i).padStart(4, '0')}`
    dirIds.push(id)
    await db.runAsync(
      'INSERT INTO directories (id, path, createdAt, nameSortKey) VALUES (?, ?, ?, ?)',
      id,
      name,
      Date.now(),
      naturalSortKey(name),
    )
  }

  console.log(`  Creating ${tagCount} tags...`)
  const tagIds: string[] = []
  const tagNames = ['travel', 'family', 'work', 'archive', 'screenshots']
  const now = Date.now()
  for (const name of tagNames) {
    const id = `tag-${name}`
    tagIds.push(id)
    await db.runAsync(
      'INSERT OR IGNORE INTO tags (id, name, createdAt, usedAt, system) VALUES (?, ?, ?, ?, 0)',
      id,
      name,
      now,
      now,
    )
  }

  console.log(`  Generating file records...`)
  const baseTime = Date.now() - 365 * 24 * 60 * 60 * 1000
  let fileIndex = 0
  let batchBuffer: Row[] = []
  let objectBuffer: Row[] = []
  let fsBuffer: Row[] = []
  let tagBuffer: Row[] = []
  let objectCount = 0
  let fsCount = 0

  async function flushBatch() {
    const files = batchBuffer
    const objects = objectBuffer
    const fsRows = fsBuffer
    const tags = tagBuffer
    batchBuffer = []
    objectBuffer = []
    fsBuffer = []
    tagBuffer = []
    await db.withTransactionAsync(async (tx) => {
      if (files.length > 0) await sql.insertMany(tx, 'files', files)
      if (objects.length > 0) await sql.insertMany(tx, 'objects', objects)
      if (fsRows.length > 0) await sql.insertMany(tx, 'fs', fsRows)
      if (tags.length > 0) await sql.insertMany(tx, 'file_tags', tags)
    })
  }

  for (const { groups, versions } of dist) {
    for (let g = 0; g < groups; g++) {
      const groupName = versions === 1 ? `file-${fileIndex}.jpg` : `vgroup-${versions}v-${g}.pdf`
      const dirSlot = g % 55
      const dirId = dirSlot < dirIds.length ? dirIds[dirSlot] : null
      // Set here because the insert trigger joins a row only to a current
      // version of its name, and each group's current version comes last.
      const stackId = `f-${fileIndex}`

      for (let v = 0; v < versions; v++) {
        const id = `f-${fileIndex}`
        const typeIdx = fileIndex % TYPES.length
        const createdAt = baseTime + fileIndex * 1000
        const updatedAt = createdAt + v * 86400000
        const size = 1000 + (fileIndex % 100000) * 100

        const isCurrent = v === versions - 1 ? 1 : 0
        batchBuffer.push({
          id,
          name: groupName,
          nameSortKey: naturalSortKey(groupName),
          size,
          createdAt,
          updatedAt,
          type: TYPES[typeIdx],
          kind: 'file',
          mediaAssetId: null,
          hash: `hash-${fileIndex}`,
          addedAt: createdAt,
          thumbForId: null,
          thumbSize: null,
          directoryId: dirId,
          trashedAt: null,
          deletedAt: null,
          lostReason: null,
          current: isCurrent,
          stackId,
        })

        // 80% get objects
        if (fileIndex % 5 !== 0) {
          objectBuffer.push({
            fileId: id,
            indexerURL: INDEXER_URL,
            id: `obj-${fileIndex}`,
            ...objectColumns(
              { id, name: groupName, size, hash: `hash-${fileIndex}`, createdAt },
              fileIndex,
            ),
            createdAt,
            updatedAt,
          })
          objectCount++
        }

        // 30% get fs entries
        if (fileIndex % 10 < 3) {
          fsBuffer.push({
            fileId: id,
            size,
            addedAt: createdAt,
            usedAt: createdAt,
          })
          fsCount++
        }

        // Assign tags: each tag to ~15% of files
        for (let t = 0; t < tagIds.length; t++) {
          if ((fileIndex + t * 7) % 7 === 0) {
            tagBuffer.push({ fileId: id, tagId: tagIds[t] })
          }
        }

        fileIndex++

        if (batchBuffer.length >= BATCH_SIZE) {
          await flushBatch()
          if (fileIndex % 100_000 === 0) {
            console.log(
              `  ${fileIndex.toLocaleString()} / ${totalRecords.toLocaleString()} records`,
            )
          }
        }
      }
    }
  }

  await flushBatch()

  const generationTimeMs = Math.round(performance.now() - start)
  console.log(`  Dataset generated in ${(generationTimeMs / 1000).toFixed(1)}s`)

  return {
    totalRecords: fileIndex,
    currentFiles: getCurrentCount(dist),
    directories: dirCount,
    tags: tagCount,
    objectsPopulated: objectCount,
    fsPopulated: fsCount,
    generationTimeMs,
  }
}

/** Directory, tag and file the library specs aim at. dir-0025 and dir-0049
 * exist at every scale because there are always at least 50 directories. */
export const LIBRARY_SAMPLES = {
  sampleDirId: 'dir-0025',
  sampleTagId: 'tag-work',
  moveTargetDirId: 'dir-0049',
}

/** When the changes `seedPathChanges` records were made, later than every stamp in the dataset. */
export const PATH_CHANGES_AT = 4_000_000_000_000

/**
 * Records 100,000 folder moves in path_changes, each its own batch, as a
 * busy month of moves can leave within the trash's 30 days, and then a move
 * of the folder holding one live file to another folder. Answers that file,
 * for the spec that has it arrive from another device, up to 500 live files
 * of that folder, which all follow the move, and 1,000 live files in other
 * folders, which no recorded change reaches. A base commit with no
 * path_changes table records nothing and answers null.
 */
export async function seedPathChanges(
  db: DatabaseAdapter,
): Promise<{ arriving: string; following: string[]; elsewhere: string[] } | null> {
  const table = await db.getFirstAsync(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'path_changes'",
  )
  if (!table) return null
  await db.runAsync(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
     INSERT INTO path_changes (path, toPath, at, batch)
     SELECT 'away-' || i, 'back-' || i, ?, i FROM n`,
    PATH_CHANGES_AT,
  )
  const arriving = await db.getFirstAsync<{ id: string; path: string }>(
    `SELECT f.id, d.path FROM files f JOIN directories d ON d.id = f.directoryId
     WHERE f.directoryId = ? AND f.kind = 'file' AND f.trashedAt IS NULL ORDER BY f.id LIMIT 1`,
    LIBRARY_SAMPLES.sampleDirId,
  )
  const target = await db.getFirstAsync<{ path: string }>(
    'SELECT path FROM directories WHERE id = ?',
    LIBRARY_SAMPLES.moveTargetDirId,
  )
  if (!arriving || !target) throw new Error('dataset has no file to arrive in the sample folder')
  await db.runAsync(
    'INSERT INTO path_changes (path, toPath, at, batch) VALUES (?, ?, ?, 100001)',
    arriving.path,
    target.path,
    PATH_CHANGES_AT,
  )
  const elsewhere = await db.getAllAsync<{ id: string }>(
    `SELECT f.id FROM files f LEFT JOIN directories d ON d.id = f.directoryId
     WHERE f.kind = 'file' AND f.trashedAt IS NULL AND f.deletedAt IS NULL
       AND (d.path IS NULL OR (d.path != ? AND d.path NOT LIKE ? || '/%'))
     ORDER BY f.id LIMIT 1000`,
    arriving.path,
    arriving.path,
  )
  const following = await db.getAllAsync<{ id: string }>(
    `SELECT id FROM files WHERE directoryId = ? AND kind = 'file' AND trashedAt IS NULL
       AND deletedAt IS NULL ORDER BY id LIMIT 500`,
    LIBRARY_SAMPLES.sampleDirId,
  )
  return {
    arriving: arriving.id,
    following: following.map((f) => f.id),
    elsewhere: elsewhere.map((f) => f.id),
  }
}

/** A file in the middle of the records, so filePosition has to count half the
 * library at any scale. */
export function librarySampleFileId(info: DatasetInfo): string {
  return `f-${Math.floor(info.totalRecords / 2)}`
}

export { INDEXER_URL }
