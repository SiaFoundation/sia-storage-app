import { createBetterSqlite3Database } from '@siastorage/node-adapters/database'
import type { DatabaseAdapter } from '../../adapters/db'
import { runMigrations } from '..'
import { coreMigrations, sortMigrations } from '.'
import { migration_20261214_120000_files_added_elsewhere_at } from './20261214_120000_files_added_elsewhere_at'

async function insertFile(
  db: DatabaseAdapter,
  id: string,
  addedAt: number,
  kind = 'file',
  createdAt = 1,
) {
  await db.runAsync(
    `INSERT INTO files (id, name, size, type, kind, createdAt, updatedAt, addedAt, hash)
     VALUES (?, ?, 1, 'text/plain', ?, ?, ?, ?, 'sha256:h')`,
    id,
    `${id}.txt`,
    kind,
    createdAt,
    createdAt,
    addedAt,
  )
}

async function insertObject(
  db: DatabaseAdapter,
  fileId: string,
  indexerURL: string,
  createdAt: number,
) {
  await db.runAsync(
    `INSERT INTO objects (fileId, indexerURL, id, slabs, encryptedDataKey, encryptedMetadataKey,
       encryptedMetadata, dataSignature, metadataSignature, createdAt, updatedAt)
     VALUES (?, ?, ?, '[]', '', '', '', '', '', ?, ?)`,
    fileId,
    indexerURL,
    `${fileId}-${indexerURL}`,
    createdAt,
    createdAt,
  )
}

it('gives a file synced from another device the time its first object was made, or the time it was saved from a share link, and leaves files added here and thumbnails alone', async () => {
  const db = createBetterSqlite3Database()
  await runMigrations(
    db,
    sortMigrations(coreMigrations).filter(
      (m) => m.id < migration_20261214_120000_files_added_elsewhere_at.id,
    ),
  )
  // Added here at 5000 and uploaded at 5100.
  await insertFile(db, 'mine', 5000)
  await insertObject(db, 'mine', 'a', 5100)
  // Synced here at 9000, with objects on two indexers made at 3000 and 1000.
  await insertFile(db, 'synced', 9000)
  await insertObject(db, 'synced', 'a', 3000)
  await insertObject(db, 'synced', 'b', 1000)
  // Added here and not uploaded yet.
  await insertFile(db, 'waiting', 7000)
  // Saved here at 6000 from a share link, whose object keeps the sharer's
  // upload time of 2000.
  await insertFile(db, 'shared', 6000, 'file', 6000)
  await insertObject(db, 'shared', 'a', 2000)
  // Saved from a share link at 7500 on another device and synced here at 9000.
  await insertFile(db, 'shared-synced', 9000, 'file', 7500)
  await insertObject(db, 'shared-synced', 'a', 2000)
  // A thumbnail synced here, which the recent files list never shows.
  await insertFile(db, 'thumb', 9000, 'thumb')
  await insertObject(db, 'thumb', 'a', 2000)

  await migration_20261214_120000_files_added_elsewhere_at.up(db)

  const rows = await db.getAllAsync<{ id: string; addedElsewhereAt: number | null }>(
    'SELECT id, addedElsewhereAt FROM files ORDER BY id',
  )
  expect(rows).toEqual([
    { id: 'mine', addedElsewhereAt: null },
    { id: 'shared', addedElsewhereAt: null },
    { id: 'shared-synced', addedElsewhereAt: 7500 },
    { id: 'synced', addedElsewhereAt: 1000 },
    { id: 'thumb', addedElsewhereAt: null },
    { id: 'waiting', addedElsewhereAt: null },
  ])
})
