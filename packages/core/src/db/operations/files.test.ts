import type { DatabaseAdapter } from '../../adapters/db'
import {
  createFileWithLocalObject,
  moveFilesAllVersions,
  relocateAllFileVersions,
  deleteFileAndThumbnails,
  deleteFileById,
  deleteFilesAndThumbnails,
  deleteLostFilesAndThumbnails,
  deleteManyFilesByIds,
  insertFile,
  insertManyFiles,
  tombstoneFiles,
  queryFileByContentHash,
  queryFileByObjectId,
  queryFiles,
  queryCurrentFilesByNamesInDirectory,
  queryFilesByContentHashes,
  queryFileCount,
  recalculateCurrentForGroups,
  queryFileStats,
  queryLostFiles,
  queryRecentFiles,
  recordAddedElsewhere,
  queryUnsentOlderVersion,
  tombstoneUnsentOlderVersion,
  queryUnuploadedFileBytes,
  queryUnuploadedFileCount,
  readFile,
  readFileWithObjects,
  readFilesByIds,
  updateFile,
  updateManyFiles,
  upsertManyFiles,
} from './files'
import { insertDirectory } from './directories'
import { insertShareLink, insertShareLinkFile } from './shareLinks'
import { trashFilesAndThumbnails } from './trash'
import { upsertFsMeta } from './fs'
import {
  clearObjectIfUnchanged,
  clearObjectsNeedsSyncUp,
  deleteObject,
  insertObject,
  markAllObjectsNeedsSyncUp,
} from './localObjects'
import { db, setupTestDb, teardownTestDb } from './test-setup'

function makeFileRecord(id: string, overrides?: Partial<any>) {
  return {
    id,
    name: `${id}.jpg`,
    type: 'image/jpeg',
    kind: 'file' as const,
    size: 100,
    hash: `sha256:hash-${id}` as const,
    createdAt: 1000,
    updatedAt: 1000,
    mediaAssetId: null,
    addedAt: 1000,
    trashedAt: null,
    deletedAt: null,
    ...overrides,
  }
}

function makeLocalObject(fileId: string, overrides?: Partial<any>) {
  return {
    fileId,
    indexerURL: 'https://indexer.example.com',
    id: `obj-${fileId}`,
    slabs: [],
    encryptedDataKey: new Uint8Array([1, 2, 3]).buffer as ArrayBuffer,
    encryptedMetadataKey: new Uint8Array([4, 5, 6]).buffer as ArrayBuffer,
    encryptedMetadata: new Uint8Array([7, 8, 9]).buffer as ArrayBuffer,
    dataSignature: new Uint8Array([10, 11]).buffer as ArrayBuffer,
    metadataSignature: new Uint8Array([12, 13]).buffer as ArrayBuffer,
    createdAt: new Date(1000),
    updatedAt: new Date(1000),
    ...overrides,
  }
}

const INDEXER_URL = 'https://indexer.example.com'

/** Reads a file's object dirty flag (0 if the file has no object). */
async function objectFlag(fileId: string): Promise<number> {
  const row = await db().getFirstAsync<{ needsSyncUp: number }>(
    'SELECT needsSyncUp FROM objects WHERE fileId = ?',
    fileId,
  )
  return row?.needsSyncUp ?? 0
}

/** Reads a file's current-version flag. */
async function currentFlag(fileId: string): Promise<number> {
  const row = await db().getFirstAsync<{ current: number }>(
    'SELECT current FROM files WHERE id = ?',
    fileId,
  )
  return row?.current ?? 0
}

/** Clears a file's object dirty flag directly (test setup for "M flags it"). */
async function clearObjectFlag(fileId: string): Promise<void> {
  await db().runAsync('UPDATE objects SET needsSyncUp = 0 WHERE fileId = ?', fileId)
}

beforeEach(setupTestDb)
afterEach(teardownTestDb)

describe('insertFile', () => {
  it('inserts a record that can be read back by ID', async () => {
    const record = makeFileRecord('file-1')
    await insertFile(db(), record)
    const result = await readFile(db(), 'file-1')
    expect(result).not.toBeNull()
    expect(result!.id).toBe('file-1')
    expect(result!.name).toBe('file-1.jpg')
    expect(result!.size).toBe(100)
  })
})

describe('relocateAllFileVersions', () => {
  it('never moves a version clock backwards, even past a future stamp', async () => {
    const future = Date.now() + 600_000
    await insertFile(db(), makeFileRecord('v-old', { name: 'pair.bin', updatedAt: future - 1 }))
    await insertFile(db(), makeFileRecord('v-new', { name: 'pair.bin', updatedAt: future }))

    await relocateAllFileVersions(db(), 'pair.bin', null, {
      name: 'renamed.bin',
      directoryId: null,
    })

    const rows = await db().getAllAsync<{ id: string; updatedAt: number }>(
      `SELECT id, updatedAt FROM files WHERE name = 'renamed.bin' ORDER BY updatedAt DESC`,
    )
    expect(rows[0].id).toBe('v-new')
    expect(rows[0].updatedAt).toBeGreaterThan(future)
    expect(rows[1].updatedAt).toBeGreaterThan(future - 1)
  })
})

describe('relocateAllFileVersions', () => {
  it('renames a version that arrives while the rename waits for its transaction', async () => {
    await insertFile(db(), makeFileRecord('v1', { name: 'doc.txt', updatedAt: 1000 }))
    const adapter = db()
    // Sync-down commits another device's version just before the rename's
    // transaction begins.
    const late: DatabaseAdapter = {
      ...adapter,
      withTransactionAsync: async (fn) => {
        await insertFile(adapter, makeFileRecord('v2', { name: 'doc.txt', updatedAt: 2000 }))
        return adapter.withTransactionAsync(fn)
      },
    }

    await relocateAllFileVersions(late, 'doc.txt', null, { name: 'renamed.txt', directoryId: null })

    expect(await db().getAllAsync(`SELECT id, name FROM files ORDER BY id`)).toEqual([
      { id: 'v1', name: 'renamed.txt' },
      { id: 'v2', name: 'renamed.txt' },
    ])
  })
})

describe('moveFilesAllVersions', () => {
  it('returns each moved id once when the transaction body runs a second time', async () => {
    // The mobile adapter runs a body again after a native-handle error. Here
    // the first attempt rolls back and the second commits.
    const adapter = db()
    const retrying: DatabaseAdapter = {
      ...adapter,
      withTransactionAsync: async (fn) => {
        await adapter
          .withTransactionAsync(async (tx) => {
            await fn(tx)
            throw new Error('native handle lost')
          })
          .catch(() => {})
        await adapter.withTransactionAsync(fn)
      },
    }
    const dir = await insertDirectory(db(), 'Dest')
    await insertFile(db(), makeFileRecord('r-old', { name: 'retry.bin', updatedAt: 1000 }))
    await insertFile(db(), makeFileRecord('r-new', { name: 'retry.bin', updatedAt: 2000 }))

    const moved = await moveFilesAllVersions(retrying, ['r-new'], dir.id)

    expect(moved).toEqual(['r-new', 'r-old'])
  })

  it('never moves a version clock backwards, even past a future stamp', async () => {
    const future = Date.now() + 600_000
    const dir = await insertDirectory(db(), 'Dest')
    await insertFile(db(), makeFileRecord('m-old', { name: 'mv.bin', updatedAt: future - 1 }))
    await insertFile(db(), makeFileRecord('m-new', { name: 'mv.bin', updatedAt: future }))

    await moveFilesAllVersions(db(), ['m-new'], dir.id)

    const rows = await db().getAllAsync<{ id: string; updatedAt: number }>(
      `SELECT id, updatedAt FROM files WHERE name = 'mv.bin' ORDER BY updatedAt DESC`,
    )
    expect(rows[0].id).toBe('m-new')
    expect(rows[0].updatedAt).toBeGreaterThan(future)
    expect(rows[1].updatedAt).toBeGreaterThan(future - 1)
  })
})

describe('createFileWithLocalObject', () => {
  it('lands the file in its directory in the same insert', async () => {
    const dir = await insertDirectory(db(), 'Docs')
    await createFileWithLocalObject(db(), makeFileRecord('file-1'), makeLocalObject('file-1'), {
      directoryId: dir.id,
    })
    const row = await db().getFirstAsync<{ directoryId: string | null }>(
      'SELECT directoryId FROM files WHERE id = ?',
      'file-1',
    )
    expect(row?.directoryId).toBe(dir.id)
  })
})

describe('needsSyncUp dirty flag (on objects)', () => {
  it('insertFile alone creates no object, so there is nothing to sync up', async () => {
    // A never-uploaded file has no object row and no dirty flag; the uploader
    // discovers it separately (queryUnuploadedFiles), not via needsSyncUp.
    await insertFile(db(), makeFileRecord('file-1'))
    const row = await db().getFirstAsync<{ id: string }>(
      'SELECT id FROM objects WHERE fileId = ?',
      'file-1',
    )
    expect(row).toBeNull()
  })

  it('insertObject creates the object flagged dirty', async () => {
    // The freshly pinned object carries the pushed metadata; needsSyncUp=1
    // reconciles it on the next pass and covers an edit that raced the upload.
    await insertFile(db(), makeFileRecord('file-1'))
    await insertObject(db(), makeLocalObject('file-1'))
    expect(await objectFlag('file-1')).toBe(1)
  })

  it('updateFile re-flags a clean object', async () => {
    await insertFile(db(), makeFileRecord('file-1', { updatedAt: 1000 }))
    await insertObject(db(), makeLocalObject('file-1'))
    await clearObjectFlag('file-1')
    expect(await objectFlag('file-1')).toBe(0)
    await updateFile(db(), { id: 'file-1', name: 'renamed.jpg' }, { updatedAt: 'now' })
    expect(await objectFlag('file-1')).toBe(1)
  })

  it('clearObjectIfUnchanged clears only when files.updatedAt matches', async () => {
    await insertFile(db(), makeFileRecord('file-1', { updatedAt: 1000 }))
    await insertObject(db(), makeLocalObject('file-1'))
    expect(await objectFlag('file-1')).toBe(1)
    // Stale expectation: a concurrent edit moved files.updatedAt, so the clear must no-op.
    await clearObjectIfUnchanged(db(), 'obj-file-1', INDEXER_URL, 999)
    expect(await objectFlag('file-1')).toBe(1)
    await clearObjectIfUnchanged(db(), 'obj-file-1', INDEXER_URL, 1000)
    expect(await objectFlag('file-1')).toBe(0)
  })

  it('tombstoneFiles flags local deletes but leaves remote-driven deletes clean', async () => {
    await insertFile(db(), makeFileRecord('local-del', { updatedAt: 1000 }))
    await insertObject(db(), makeLocalObject('local-del'))
    await clearObjectFlag('local-del')
    await tombstoneFiles(db(), ['local-del'], Date.now())
    expect(await objectFlag('local-del')).toBe(1)

    await insertFile(db(), makeFileRecord('remote-del', { updatedAt: 1000 }))
    await insertObject(db(), makeLocalObject('remote-del'))
    await clearObjectFlag('remote-del')
    await tombstoneFiles(db(), ['remote-del'], Date.now(), { setNeedsSyncUp: false })
    expect(await objectFlag('remote-del')).toBe(0)
  })

  it('tombstoneFiles flags the objects of every passed file id', async () => {
    // tombstoneFiles flags only the ids it is given; thumbForId-based thumbnail
    // flagging is tombstoneFilesAndThumbnails' job (covered in trash.test.ts).
    await insertFile(db(), makeFileRecord('a', { updatedAt: 1000 }))
    await insertFile(db(), makeFileRecord('b', { updatedAt: 1000 }))
    await insertObject(db(), makeLocalObject('a', { id: 'obj-a' }))
    await insertObject(db(), makeLocalObject('b', { id: 'obj-b' }))
    await clearObjectFlag('a')
    await clearObjectFlag('b')
    await tombstoneFiles(db(), ['a', 'b'], Date.now())
    expect(await objectFlag('a')).toBe(1)
    expect(await objectFlag('b')).toBe(1)
  })

  it('clearObjectsNeedsSyncUp clears the flag without checking updatedAt', async () => {
    await insertFile(db(), makeFileRecord('uncond', { updatedAt: 1000 }))
    await insertObject(db(), makeLocalObject('uncond', { id: 'obj-uncond' }))
    expect(await objectFlag('uncond')).toBe(1)
    await clearObjectsNeedsSyncUp(db(), INDEXER_URL, ['obj-uncond'])
    expect(await objectFlag('uncond')).toBe(0)
  })

  it('markAllObjectsNeedsSyncUp re-flags every object', async () => {
    await insertManyFiles(db(), [
      makeFileRecord('a', { updatedAt: 1000 }),
      makeFileRecord('b', { updatedAt: 1000 }),
    ])
    await insertObject(db(), makeLocalObject('a', { id: 'obj-a' }))
    await insertObject(db(), makeLocalObject('b', { id: 'obj-b' }))
    await clearObjectFlag('a')
    await clearObjectFlag('b')
    await markAllObjectsNeedsSyncUp(db())
    expect(await objectFlag('a')).toBe(1)
    expect(await objectFlag('b')).toBe(1)
  })
})

describe('readFile', () => {
  it('returns record with objects map', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    await insertObject(db(), makeLocalObject('file-1'))
    const result = await readFile(db(), 'file-1')
    expect(result).not.toBeNull()
    expect(result!.objects['https://indexer.example.com']).toBeDefined()
    expect(result!.objects['https://indexer.example.com'].id).toBe('obj-file-1')
  })

  it('returns null for non-existent ID', async () => {
    const result = await readFile(db(), 'does-not-exist')
    expect(result).toBeNull()
  })

  it('excludes slabs from objects', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    await insertObject(db(), makeLocalObject('file-1'))
    const result = await readFile(db(), 'file-1')
    const obj = result!.objects['https://indexer.example.com']
    expect(obj).toBeDefined()
    expect(obj).not.toHaveProperty('slabs')
  })
})

describe('readFileWithObjects', () => {
  it('includes slabs in objects', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    await insertObject(db(), makeLocalObject('file-1'))
    const result = await readFileWithObjects(db(), 'file-1')
    expect(result).not.toBeNull()
    const obj = result!.objects['https://indexer.example.com']
    expect(obj).toBeDefined()
    expect(obj).toHaveProperty('slabs')
  })
})

describe('readFilesByIds', () => {
  it('batch reads with objects joined', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    await insertFile(db(), makeFileRecord('file-2'))
    await insertObject(db(), makeLocalObject('file-1'))
    const results = await readFilesByIds(db(), ['file-1', 'file-2'])
    expect(results).toHaveLength(2)
    const f1 = results.find((r) => r.id === 'file-1')
    expect(f1!.objects['https://indexer.example.com']).toBeDefined()
  })

  it('returns empty array for empty input', async () => {
    const results = await readFilesByIds(db(), [])
    expect(results).toEqual([])
  })

  it('returns only matching IDs', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    const results = await readFilesByIds(db(), ['file-1', 'file-999'])
    expect(results).toHaveLength(1)
    expect(results[0].id).toBe('file-1')
  })
})

describe('insertManyFiles', () => {
  it('batch inserts in transaction and all are readable', async () => {
    const records = [makeFileRecord('file-1'), makeFileRecord('file-2'), makeFileRecord('file-3')]
    await insertManyFiles(db(), records)
    const results = await readFilesByIds(db(), ['file-1', 'file-2', 'file-3'])
    expect(results).toHaveLength(3)
  })

  it('handles empty array', async () => {
    await insertManyFiles(db(), [])
    const results = await queryFiles(db(), { order: 'ASC' })
    expect(results).toHaveLength(0)
  })

  it('files all rows into directoryId when supplied', async () => {
    const dir = await insertDirectory(db(), 'Media')
    const records = [makeFileRecord('file-1'), makeFileRecord('file-2')]
    await insertManyFiles(db(), records, { directoryId: dir.id })
    const rows = await db().getAllAsync<{ id: string; directoryId: string | null }>(
      'SELECT id, directoryId FROM files WHERE id IN (?, ?)',
      'file-1',
      'file-2',
    )
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.directoryId === dir.id)).toBe(true)
  })

  it('leaves rows at root when directoryId is null or omitted', async () => {
    await insertManyFiles(db(), [makeFileRecord('file-1')], { directoryId: null })
    await insertManyFiles(db(), [makeFileRecord('file-2')])
    const rows = await db().getAllAsync<{ id: string; directoryId: string | null }>(
      'SELECT id, directoryId FROM files WHERE id IN (?, ?)',
      'file-1',
      'file-2',
    )
    expect(rows.every((r) => r.directoryId === null)).toBe(true)
  })
})

describe('updateFile', () => {
  it('updates specified fields', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    await updateFile(db(), { id: 'file-1', name: 'renamed.jpg' }, { updatedAt: 'now' })
    const result = await readFile(db(), 'file-1')
    expect(result!.name).toBe('renamed.jpg')
  })

  it('auto-sets updatedAt', async () => {
    await insertFile(db(), makeFileRecord('file-1', { updatedAt: 1000 }))
    await updateFile(db(), { id: 'file-1', name: 'renamed.jpg' }, { updatedAt: 'now' })
    const result = await readFile(db(), 'file-1')
    expect(result!.updatedAt).toBeGreaterThan(1000)
  })

  it('recalculates current when the auto-bumped updatedAt makes an old version newest', async () => {
    await insertFile(db(), makeFileRecord('v1', { name: 'a.txt', updatedAt: 100 }))
    await insertFile(db(), makeFileRecord('v2', { name: 'a.txt', updatedAt: 200 }))
    await recalculateCurrentForGroups(db(), [{ name: 'a.txt', directoryId: null }])
    expect(await currentFlag('v2')).toBe(1)

    // A size-only update with default options auto-bumps v1's updatedAt to now, making it the
    // group's newest row; the current pointer must follow.
    await updateFile(db(), { id: 'v1', size: 4096 }, { updatedAt: 'now' })

    expect(await currentFlag('v1')).toBe(1)
    expect(await currentFlag('v2')).toBe(0)
  })

  it('can carry an explicit updatedAt', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    await updateFile(db(), { id: 'file-1', name: 'renamed.jpg' }, { updatedAt: 5000 })
    const result = await readFile(db(), 'file-1')
    expect(result!.updatedAt).toBe(5000)
  })
})

describe('updateManyFiles', () => {
  it('batch updates in transaction', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    await insertFile(db(), makeFileRecord('file-2'))
    await updateManyFiles(
      db(),
      [
        { id: 'file-1', name: 'a.jpg' },
        { id: 'file-2', name: 'b.jpg' },
      ],
      { updatedAt: 'now' },
    )
    const r1 = await readFile(db(), 'file-1')
    const r2 = await readFile(db(), 'file-2')
    expect(r1!.name).toBe('a.jpg')
    expect(r2!.name).toBe('b.jpg')
  })

  it('handles empty array', async () => {
    await updateManyFiles(db(), [], { updatedAt: 'now' })
  })
})

describe('deleteFileById', () => {
  it('deletes a record', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    await deleteFileById(db(), 'file-1')
    const result = await readFile(db(), 'file-1')
    expect(result).toBeNull()
  })
})

describe('deleteManyFilesByIds', () => {
  it('batch deletes in transaction', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    await insertFile(db(), makeFileRecord('file-2'))
    await deleteManyFilesByIds(db(), ['file-1', 'file-2'])
    const r1 = await readFile(db(), 'file-1')
    const r2 = await readFile(db(), 'file-2')
    expect(r1).toBeNull()
    expect(r2).toBeNull()
  })

  it('handles empty array', async () => {
    await deleteManyFilesByIds(db(), [])
  })
})

describe('deleteFileAndThumbnails', () => {
  it('deletes file and its thumbnails', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    await insertFile(db(), makeFileRecord('thumb-1', { thumbForId: 'file-1', kind: 'thumbnail' }))
    await insertFile(db(), makeFileRecord('thumb-2', { thumbForId: 'file-1', kind: 'thumbnail' }))
    await deleteFileAndThumbnails(db(), 'file-1')
    const file = await readFile(db(), 'file-1')
    const t1 = await readFile(db(), 'thumb-1')
    const t2 = await readFile(db(), 'thumb-2')
    expect(file).toBeNull()
    expect(t1).toBeNull()
    expect(t2).toBeNull()
  })
})

describe('deleteFilesAndThumbnails', () => {
  it('batch deletes files and their thumbnails', async () => {
    await insertFile(db(), makeFileRecord('file-1'))
    await insertFile(db(), makeFileRecord('file-2'))
    await insertFile(db(), makeFileRecord('thumb-1', { thumbForId: 'file-1', kind: 'thumbnail' }))
    await insertFile(db(), makeFileRecord('thumb-2', { thumbForId: 'file-2', kind: 'thumbnail' }))
    await deleteFilesAndThumbnails(db(), ['file-1', 'file-2'])
    expect(await readFile(db(), 'file-1')).toBeNull()
    expect(await readFile(db(), 'file-2')).toBeNull()
    expect(await readFile(db(), 'thumb-1')).toBeNull()
    expect(await readFile(db(), 'thumb-2')).toBeNull()
  })

  it('handles empty array', async () => {
    await deleteFilesAndThumbnails(db(), [])
  })
})

describe('deleteLostFilesAndThumbnails', () => {
  it('deletes files not pinned to indexer and not on local fs', async () => {
    const indexerURL = 'https://indexer.example.com'
    await insertFile(db(), makeFileRecord('pinned'))
    await insertObject(db(), makeLocalObject('pinned', { indexerURL }))
    await insertFile(db(), makeFileRecord('local-only'))
    await upsertFsMeta(db(), {
      fileId: 'local-only',
      size: 100,
      addedAt: 1000,
      usedAt: 1000,
    })
    await insertFile(db(), makeFileRecord('lost'))
    const deletedCount = await deleteLostFilesAndThumbnails(db(), indexerURL)
    expect(deletedCount).toBe(1)
    expect(await readFile(db(), 'pinned')).not.toBeNull()
    expect(await readFile(db(), 'local-only')).not.toBeNull()
    expect(await readFile(db(), 'lost')).toBeNull()
  })

  it('returns 0 when no files are lost', async () => {
    const indexerURL = 'https://indexer.example.com'
    await insertFile(db(), makeFileRecord('pinned'))
    await insertObject(db(), makeLocalObject('pinned', { indexerURL }))
    const deletedCount = await deleteLostFilesAndThumbnails(db(), indexerURL)
    expect(deletedCount).toBe(0)
  })

  it('spares a file lost against this indexer but hosted on another', async () => {
    // No object on the queried indexer, but one on B: deleting the row would cascade the B
    // object away, so the file must survive this indexer's cleanup.
    await insertFile(db(), makeFileRecord('on-b'))
    await insertObject(db(), makeLocalObject('on-b', { indexerURL: 'https://b.example.com' }))
    await insertFile(db(), makeFileRecord('lost'))

    const deletedCount = await deleteLostFilesAndThumbnails(db(), INDEXER_URL)
    expect(deletedCount).toBe(1)
    expect(await readFile(db(), 'on-b')).not.toBeNull()
    expect(await readFile(db(), 'lost')).toBeNull()
  })
})

describe('queryLostFiles', () => {
  const indexerURL = 'https://indexer.example.com'

  it('returns files with an explicit lostReason even when pinned or local', async () => {
    await insertFile(db(), makeFileRecord('explicit-pinned', { lostReason: 'Corrupted' }))
    await insertObject(db(), makeLocalObject('explicit-pinned', { indexerURL }))
    await insertFile(db(), makeFileRecord('explicit-local', { lostReason: 'Unreadable' }))
    await upsertFsMeta(db(), {
      fileId: 'explicit-local',
      size: 100,
      addedAt: 1000,
      usedAt: 1000,
    })
    const results = await queryLostFiles(db(), indexerURL)
    const ids = results.map((r) => r.id).sort()
    expect(ids).toEqual(['explicit-local', 'explicit-pinned'])
  })

  it('returns files that are hashed but missing from both objects and fs', async () => {
    await insertFile(db(), makeFileRecord('implicit-lost'))
    const results = await queryLostFiles(db(), indexerURL)
    expect(results.map((r) => r.id)).toEqual(['implicit-lost'])
  })

  it('excludes pinned and local-only files', async () => {
    await insertFile(db(), makeFileRecord('pinned'))
    await insertObject(db(), makeLocalObject('pinned', { indexerURL }))
    await insertFile(db(), makeFileRecord('local-only'))
    await upsertFsMeta(db(), {
      fileId: 'local-only',
      size: 100,
      addedAt: 1000,
      usedAt: 1000,
    })
    const results = await queryLostFiles(db(), indexerURL)
    expect(results).toHaveLength(0)
  })

  it('orders results by addedAt DESC', async () => {
    await insertFile(db(), makeFileRecord('older', { addedAt: 1000 }))
    await insertFile(db(), makeFileRecord('newer', { addedAt: 2000 }))
    const results = await queryLostFiles(db(), indexerURL)
    expect(results.map((r) => r.id)).toEqual(['newer', 'older'])
  })
})

describe('queryFiles', () => {
  it('returns paginated results with objects', async () => {
    await insertFile(db(), makeFileRecord('file-1', { createdAt: 1000 }))
    await insertFile(db(), makeFileRecord('file-2', { createdAt: 2000 }))
    await insertObject(db(), makeLocalObject('file-1'))
    const results = await queryFiles(db(), { order: 'ASC', limit: 10 })
    expect(results).toHaveLength(2)
    expect(results[0].id).toBe('file-1')
    expect(results[0].objects['https://indexer.example.com']).toBeDefined()
    expect(results[1].id).toBe('file-2')
  })

  it('respects order and limit', async () => {
    await insertFile(db(), makeFileRecord('file-1', { createdAt: 1000 }))
    await insertFile(db(), makeFileRecord('file-2', { createdAt: 2000 }))
    await insertFile(db(), makeFileRecord('file-3', { createdAt: 3000 }))
    const results = await queryFiles(db(), { order: 'DESC', limit: 2 })
    expect(results).toHaveLength(2)
    expect(results[0].id).toBe('file-3')
    expect(results[1].id).toBe('file-2')
  })

  it('respects after cursor', async () => {
    await insertFile(db(), makeFileRecord('file-1', { createdAt: 1000 }))
    await insertFile(db(), makeFileRecord('file-2', { createdAt: 2000 }))
    await insertFile(db(), makeFileRecord('file-3', { createdAt: 3000 }))
    const results = await queryFiles(db(), {
      order: 'ASC',
      after: { value: 1000, id: 'file-1' },
    })
    expect(results).toHaveLength(2)
    expect(results[0].id).toBe('file-2')
    expect(results[1].id).toBe('file-3')
  })

  it('filters out trashed and deleted records', async () => {
    await insertFile(db(), makeFileRecord('active'))
    await insertFile(db(), makeFileRecord('trashed', { trashedAt: 2000 }))
    await insertFile(db(), makeFileRecord('deleted', { deletedAt: 3000 }))
    const results = await queryFiles(db(), {
      order: 'ASC',
      includeThumbnails: true,
      includeOldVersions: true,
    })
    expect(results).toHaveLength(1)
    expect(results[0].id).toBe('active')
  })

  it('orders by updatedAt', async () => {
    await insertFile(db(), makeFileRecord('f1', { createdAt: 1000, updatedAt: 3000 }))
    await insertFile(db(), makeFileRecord('f2', { createdAt: 2000, updatedAt: 1000 }))
    const results = await queryFiles(db(), {
      order: 'ASC',
      orderBy: 'updatedAt',
    })
    expect(results[0].id).toBe('f2')
    expect(results[1].id).toBe('f1')
  })

  it('filters by fileExistsLocally=true', async () => {
    await insertFile(db(), makeFileRecord('local'))
    await insertFile(db(), makeFileRecord('remote'))
    await upsertFsMeta(db(), {
      fileId: 'local',
      size: 100,
      addedAt: 1000,
      usedAt: 1000,
    })
    const results = await queryFiles(db(), {
      order: 'ASC',
      fileExistsLocally: true,
    })
    expect(results.map((r) => r.id)).toEqual(['local'])
  })

  it('pages local copies with no object the same whether there are few local copies or many', async () => {
    const local = { size: 1, addedAt: 1000, usedAt: 1000 }
    for (let i = 0; i < 6; i++) {
      await insertFile(db(), makeFileRecord(`waiting-${i}`, { createdAt: 1000 + i }))
      await upsertFsMeta(db(), { fileId: `waiting-${i}`, ...local })
    }
    await insertFile(db(), makeFileRecord('uploaded', { createdAt: 1002 }))
    await upsertFsMeta(db(), { fileId: 'uploaded', ...local })
    await insertObject(db(), makeLocalObject('uploaded'))
    await insertFile(db(), makeFileRecord('remote', { createdAt: 1003 }))
    const pages = () =>
      Promise.all(
        [undefined, { value: 1002, id: 'waiting-2' }].map(async (after) => {
          const rows = await queryFiles(db(), {
            order: 'ASC',
            limit: 3,
            after,
            excludeIds: ['waiting-1'],
            pinned: { indexerURL: INDEXER_URL, isPinned: false },
            fileExistsLocally: true,
          })
          return rows.map((r) => r.id)
        }),
      )

    const fewCopies = await pages()
    expect(fewCopies).toEqual([
      ['waiting-0', 'waiting-2', 'waiting-3'],
      ['waiting-3', 'waiting-4', 'waiting-5'],
    ])

    // More local copies than a page reads from fs, none of them matching.
    await db().runAsync(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10001)
       INSERT INTO fs (fileId, size, addedAt, usedAt) SELECT 'gone-' || i, 1, 1000, 1000 FROM n`,
    )
    expect(await pages()).toEqual(fewCopies)
  })

  it('filters by fileExistsLocally=false', async () => {
    await insertFile(db(), makeFileRecord('local'))
    await insertFile(db(), makeFileRecord('remote'))
    await upsertFsMeta(db(), {
      fileId: 'local',
      size: 100,
      addedAt: 1000,
      usedAt: 1000,
    })
    const results = await queryFiles(db(), {
      order: 'ASC',
      fileExistsLocally: false,
    })
    expect(results.map((r) => r.id)).toEqual(['remote'])
  })

  it('paginates by updatedAt cursor', async () => {
    await insertFile(db(), makeFileRecord('f1', { createdAt: 1000, updatedAt: 1000 }))
    await insertFile(db(), makeFileRecord('f2', { createdAt: 2000, updatedAt: 2000 }))
    await insertFile(db(), makeFileRecord('f3', { createdAt: 3000, updatedAt: 2000 }))
    const results = await queryFiles(db(), {
      order: 'ASC',
      orderBy: 'updatedAt',
      after: { value: 1000, id: 'f1' },
    })
    expect(results.map((r) => r.id)).toEqual(['f2', 'f3'])
  })

  it('excludes trashed separately from deleted', async () => {
    await insertFile(db(), makeFileRecord('active'))
    await insertFile(db(), makeFileRecord('trashed', { trashedAt: 2000 }))
    await insertFile(db(), makeFileRecord('deleted', { deletedAt: 3000, trashedAt: 3000 }))
    const active = await queryFiles(db(), {
      order: 'ASC',
      includeThumbnails: true,
      includeOldVersions: true,
    })
    expect(active.map((r) => r.id)).toEqual(['active'])
    const all = await queryFiles(db(), {
      order: 'ASC',
      includeThumbnails: true,
      includeOldVersions: true,
      includeTrashed: true,
      includeDeleted: true,
    })
    expect(all).toHaveLength(3)
  })

  it('does not filter lostReason by default', async () => {
    await insertFile(db(), makeFileRecord('clean'))
    await insertFile(
      db(),
      makeFileRecord('lost', { lostReason: 'Source photo deleted from device' }),
    )
    const results = await queryFiles(db(), { order: 'ASC' })
    expect(results.map((r) => r.id).sort()).toEqual(['clean', 'lost'])
  })
})

describe('updateFile edge cases', () => {
  it('writes null values correctly', async () => {
    await insertFile(db(), makeFileRecord('f1', { trashedAt: 2000 }))
    await updateFile(db(), { id: 'f1', trashedAt: null }, { updatedAt: 'now' })
    const result = await readFile(db(), 'f1')
    expect(result!.trashedAt).toBeNull()
  })
})

describe('readFilesByIds edge cases', () => {
  it('returns tombstoned files', async () => {
    await insertFile(db(), makeFileRecord('f1', { deletedAt: 2000, trashedAt: 2000 }))
    const results = await readFilesByIds(db(), ['f1'])
    expect(results).toHaveLength(1)
    expect(results[0].deletedAt).toBe(2000)
  })
})

describe('upsertManyFiles', () => {
  it('renaming the current version away recalculates the vacated group', async () => {
    await insertFile(db(), makeFileRecord('v1', { name: 'a.txt', updatedAt: 100 }))
    await insertFile(db(), makeFileRecord('v2', { name: 'a.txt', updatedAt: 200 }))
    await recalculateCurrentForGroups(db(), [{ name: 'a.txt', directoryId: null }])
    expect(await currentFlag('v2')).toBe(1)

    await upsertManyFiles(db(), [makeFileRecord('v2', { name: 'b.txt', updatedAt: 300 })])

    expect(await currentFlag('v1')).toBe(1)
    expect(await currentFlag('v2')).toBe(1)
  })
})

describe('queryFileCount', () => {
  it('returns count matching filter options', async () => {
    await insertFile(db(), makeFileRecord('f1'))
    await insertFile(db(), makeFileRecord('f2'))
    await insertFile(db(), makeFileRecord('f3', { trashedAt: 2000 }))
    const count = await queryFileCount(db(), {
      order: 'ASC',
      includeThumbnails: true,
      includeOldVersions: true,
    })
    expect(count).toBe(2)
  })

  it('returns 0 when no records match', async () => {
    const count = await queryFileCount(db(), {
      order: 'ASC',
      includeThumbnails: true,
      includeOldVersions: true,
    })
    expect(count).toBe(0)
  })

  it('ignores limit: the aggregate counts the full filtered set', async () => {
    await insertFile(db(), makeFileRecord('f1'))
    await insertFile(db(), makeFileRecord('f2'))
    const count = await queryFileCount(db(), {
      order: 'ASC',
      includeThumbnails: true,
      includeOldVersions: true,
      limit: 0,
    })
    expect(count).toBe(2)
  })
})

describe('queryFileStats', () => {
  it('returns count and totalBytes', async () => {
    await insertFile(db(), makeFileRecord('f1', { size: 500 }))
    await insertFile(db(), makeFileRecord('f2', { size: 300 }))
    const stats = await queryFileStats(db(), { order: 'ASC' })
    expect(stats.count).toBe(2)
    expect(stats.totalBytes).toBe(800)
  })

  it('returns zeros when no records match', async () => {
    const stats = await queryFileStats(db(), {
      order: 'ASC',
      includeThumbnails: true,
      includeOldVersions: true,
    })
    expect(stats.count).toBe(0)
    expect(stats.totalBytes).toBe(0)
  })

  it('ignores limit: the aggregate sums the full filtered set', async () => {
    await insertFile(db(), makeFileRecord('f1', { size: 500 }))
    await insertFile(db(), makeFileRecord('f2', { size: 300 }))
    const stats = await queryFileStats(db(), { order: 'ASC', limit: 0 })
    expect(stats.count).toBe(2)
    expect(stats.totalBytes).toBe(800)
  })

  it('counts local copies with no object, summing the file size rather than the copy size', async () => {
    const local = { size: 1, addedAt: 1000, usedAt: 1000 }
    await insertFile(db(), makeFileRecord('waiting', { size: 500 }))
    await upsertFsMeta(db(), { fileId: 'waiting', ...local })
    await insertFile(db(), makeFileRecord('uploaded', { size: 300 }))
    await upsertFsMeta(db(), { fileId: 'uploaded', ...local })
    await insertObject(db(), makeLocalObject('uploaded'))
    await insertFile(db(), makeFileRecord('trashed', { size: 200, trashedAt: 2000 }))
    await upsertFsMeta(db(), { fileId: 'trashed', ...local })
    await insertFile(db(), makeFileRecord('remote', { size: 100 }))
    const stats = await queryFileStats(db(), {
      order: 'ASC',
      pinned: { indexerURL: INDEXER_URL, isPinned: false },
      fileExistsLocally: true,
    })
    expect(stats).toEqual({ count: 1, totalBytes: 500 })
  })
})

describe('queryUnuploadedFileBytes', () => {
  async function seedLocalBytes(fileId: string, size: number) {
    await upsertFsMeta(db(), { fileId, size, addedAt: 1000, usedAt: 1000 })
  }

  it('sums bytes of files with no objects, excluding uploaded ones', async () => {
    await insertFile(db(), makeFileRecord('local-1', { size: 500 }))
    await seedLocalBytes('local-1', 500)
    await insertFile(db(), makeFileRecord('local-2', { size: 300 }))
    await seedLocalBytes('local-2', 300)
    await insertFile(db(), makeFileRecord('uploaded-1', { size: 9999 }))
    await seedLocalBytes('uploaded-1', 9999)
    // uploaded-1 has an object, so it's excluded from the unuploaded backlog.
    await insertObject(db(), makeLocalObject('uploaded-1'))

    expect(await queryUnuploadedFileBytes(db())).toBe(800)
  })

  it('excludes a file whose local bytes are gone (lost before upload)', async () => {
    await insertFile(db(), makeFileRecord('lost-1', { size: 700 }))
    await insertFile(db(), makeFileRecord('local-1', { size: 500 }))
    await seedLocalBytes('local-1', 500)
    expect(await queryUnuploadedFileBytes(db())).toBe(500)
  })

  it('returns zero when every file is uploaded', async () => {
    await insertFile(db(), makeFileRecord('uploaded-1', { size: 100 }))
    await seedLocalBytes('uploaded-1', 100)
    await insertObject(db(), makeLocalObject('uploaded-1'))
    expect(await queryUnuploadedFileBytes(db())).toBe(0)
  })

  it('counts an older version a newer one replaced before it uploaded', async () => {
    await insertFile(db(), makeFileRecord('v1', { name: 'notes.txt', size: 200, updatedAt: 1000 }))
    await seedLocalBytes('v1', 200)
    await insertFile(db(), makeFileRecord('v2', { name: 'notes.txt', size: 300, updatedAt: 2000 }))
    await seedLocalBytes('v2', 300)
    await insertObject(db(), makeLocalObject('v2'))

    expect(await queryUnuploadedFileBytes(db())).toBe(200)
    expect(await queryUnuploadedFileCount(db())).toBe(1)
  })
})

describe('queryUnsentOlderVersion', () => {
  /** notes.txt saved here twice: v1 replaced by v2, neither uploaded. */
  async function savedTwice() {
    for (const [id, updatedAt] of [
      ['v1', 1000],
      ['v2', 2000],
    ] as const) {
      await insertFile(db(), makeFileRecord(id, { name: 'notes.txt', updatedAt }))
      await upsertFsMeta(db(), { fileId: id, size: 100, addedAt: updatedAt, usedAt: updatedAt })
    }
  }

  it('is true for an older version made here that has not uploaded', async () => {
    await savedTwice()
    expect(await queryUnsentOlderVersion(db(), 'v1')).toBe(true)
  })

  it('is false for the current version', async () => {
    await savedTwice()
    expect(await queryUnsentOlderVersion(db(), 'v2')).toBe(false)
  })

  it('is false once the older version has an object on any indexer', async () => {
    await savedTwice()
    await insertObject(db(), makeLocalObject('v1', { indexerURL: 'https://old.example.com' }))
    expect(await queryUnsentOlderVersion(db(), 'v1')).toBe(false)
  })

  it('is false once a thumbnail of the older version has an object', async () => {
    await savedTwice()
    await insertFile(
      db(),
      makeFileRecord('v1-thumb', { kind: 'thumb', thumbForId: 'v1', thumbSize: 512 }),
    )
    await insertObject(db(), makeLocalObject('v1-thumb'))
    expect(await queryUnsentOlderVersion(db(), 'v1')).toBe(false)
  })

  it('is false when a share link names the older version', async () => {
    await savedTwice()
    await insertShareLink(db(), {
      publicKey: 'pk',
      seed: '00',
      indexerURL: INDEXER_URL,
      createdAt: 3000,
      expiresAt: null,
      mode: 'snapshot',
    })
    await insertShareLinkFile(db(), 'pk', 'v1', 'pending')
    expect(await queryUnsentOlderVersion(db(), 'v1')).toBe(false)
  })

  it('is false for an older version with no local copy', async () => {
    await savedTwice()
    await db().runAsync('DELETE FROM fs WHERE fileId = ?', 'v1')
    expect(await queryUnsentOlderVersion(db(), 'v1')).toBe(false)
  })

  it('is false for a trashed older version', async () => {
    await savedTwice()
    await trashFilesAndThumbnails(db(), ['v1'])
    expect(await queryUnsentOlderVersion(db(), 'v1')).toBe(false)
  })
})

describe('tombstoneUnsentOlderVersion', () => {
  async function savedTwice() {
    for (const [id, updatedAt] of [
      ['v1', 1000],
      ['v2', 2000],
    ] as const) {
      await insertFile(db(), makeFileRecord(id, { name: 'notes.txt', updatedAt }))
      await upsertFsMeta(db(), { fileId: id, size: 100, addedAt: updatedAt, usedAt: updatedAt })
    }
  }

  it('deletes an older version that has not uploaded, and says it did', async () => {
    await savedTwice()
    expect(await tombstoneUnsentOlderVersion(db(), 'v1')).toBe(true)
    expect((await readFile(db(), 'v1'))?.deletedAt).not.toBeNull()
  })

  it('leaves an older version a share link names', async () => {
    await savedTwice()
    await insertShareLink(db(), {
      publicKey: 'pk',
      seed: '00',
      indexerURL: INDEXER_URL,
      createdAt: 3000,
      expiresAt: null,
      mode: 'snapshot',
    })
    await insertShareLinkFile(db(), 'pk', 'v1', 'pending')
    expect(await tombstoneUnsentOlderVersion(db(), 'v1')).toBe(false)
    expect((await readFile(db(), 'v1'))?.deletedAt).toBeNull()
  })
})

describe('queryFileByContentHash', () => {
  it('finds file by hash', async () => {
    await insertFile(db(), makeFileRecord('f1', { hash: 'sha256:abc123' }))
    const row = await queryFileByContentHash(db(), 'sha256:abc123')
    expect(row).not.toBeNull()
    expect(row!.id).toBe('f1')
  })

  it('returns null when hash not found', async () => {
    const row = await queryFileByContentHash(db(), 'sha256:nonexistent')
    expect(row).toBeNull()
  })

  it('excludes trashed files', async () => {
    await insertFile(db(), makeFileRecord('f1', { hash: 'sha256:abc123', trashedAt: 2000 }))
    const row = await queryFileByContentHash(db(), 'sha256:abc123')
    expect(row).toBeNull()
  })

  it('excludes deleted files', async () => {
    await insertFile(db(), makeFileRecord('f1', { hash: 'sha256:abc123', deletedAt: 2000 }))
    const row = await queryFileByContentHash(db(), 'sha256:abc123')
    expect(row).toBeNull()
  })
})

describe('queryFilesByContentHashes', () => {
  it('finds files by content hashes', async () => {
    await insertFile(db(), makeFileRecord('f1', { hash: 'sha256:hash-a' }))
    await insertFile(db(), makeFileRecord('f2', { hash: 'sha256:hash-b' }))
    await insertFile(db(), makeFileRecord('f3', { hash: 'sha256:hash-c' }))
    const rows = await queryFilesByContentHashes(db(), ['sha256:hash-a', 'sha256:hash-c'])
    expect(rows.map((r) => r.id).sort()).toEqual(['f1', 'f3'])
  })

  it('excludes trashed files', async () => {
    await insertFile(db(), makeFileRecord('f1', { hash: 'sha256:hash-a', trashedAt: 2000 }))
    const rows = await queryFilesByContentHashes(db(), ['sha256:hash-a'])
    expect(rows).toEqual([])
  })

  it('excludes deleted files', async () => {
    await insertFile(db(), makeFileRecord('f1', { hash: 'sha256:hash-a', deletedAt: 2000 }))
    const rows = await queryFilesByContentHashes(db(), ['sha256:hash-a'])
    expect(rows).toEqual([])
  })
})

describe('queryCurrentFilesByNamesInDirectory', () => {
  // Move a row to a different directory and recompute current flags for both
  // the source (root) and the destination groups, so each group's lone row
  // ends up current = 1.
  async function moveAndRecalc(id: string, directoryId: string | null) {
    const row = await db().getFirstAsync<{ name: string; directoryId: string | null }>(
      'SELECT name, directoryId FROM files WHERE id = ?',
      id,
    )
    if (!row) throw new Error(`row ${id} not found`)
    await db().runAsync('UPDATE files SET directoryId = ? WHERE id = ?', directoryId, id)
    await recalculateCurrentForGroups(db(), [
      { name: row.name, directoryId: row.directoryId },
      { name: row.name, directoryId },
    ])
  }

  it('matches by name within the given directoryId', async () => {
    const dir = await insertDirectory(db(), 'Docs')
    await insertFile(db(), makeFileRecord('root-a', { name: 'notes.txt' }))
    await insertFile(db(), makeFileRecord('dir-a', { name: 'notes.txt' }))
    await moveAndRecalc('dir-a', dir.id)
    const root = await queryCurrentFilesByNamesInDirectory(db(), ['notes.txt'], null)
    expect(root.map((r) => r.id)).toEqual(['root-a'])
    const inDir = await queryCurrentFilesByNamesInDirectory(db(), ['notes.txt'], dir.id)
    expect(inDir.map((r) => r.id)).toEqual(['dir-a'])
  })

  it('matches multiple names in one round-trip', async () => {
    await insertFile(db(), makeFileRecord('a', { name: 'a.txt' }))
    await insertFile(db(), makeFileRecord('b', { name: 'b.txt' }))
    await insertFile(db(), makeFileRecord('c', { name: 'c.txt' }))
    const rows = await queryCurrentFilesByNamesInDirectory(db(), ['a.txt', 'c.txt'], null)
    expect(rows.map((r) => r.id).sort()).toEqual(['a', 'c'])
  })

  it('returns only the current version when name has prior versions', async () => {
    await insertFile(db(), makeFileRecord('v1', { name: 'doc.txt', updatedAt: 1 }))
    await insertFile(db(), makeFileRecord('v2', { name: 'doc.txt', updatedAt: 2 }))
    const rows = await queryCurrentFilesByNamesInDirectory(db(), ['doc.txt'], null)
    expect(rows.map((r) => r.id)).toEqual(['v2'])
  })

  it('excludes trashed and deleted rows', async () => {
    await insertFile(db(), makeFileRecord('t', { name: 'gone.txt', trashedAt: 1 }))
    await insertFile(db(), makeFileRecord('d', { name: 'gone.txt', deletedAt: 1 }))
    const rows = await queryCurrentFilesByNamesInDirectory(db(), ['gone.txt'], null)
    expect(rows).toEqual([])
  })

  it('returns [] when names is empty', async () => {
    await insertFile(db(), makeFileRecord('a', { name: 'a.txt' }))
    const rows = await queryCurrentFilesByNamesInDirectory(db(), [], null)
    expect(rows).toEqual([])
  })
})

describe('queryFileByObjectId', () => {
  it('finds file by object reference', async () => {
    await insertFile(db(), makeFileRecord('f1'))
    await insertObject(db(), makeLocalObject('f1'))
    const row = await queryFileByObjectId(db(), 'obj-f1', 'https://indexer.example.com')
    expect(row).not.toBeNull()
    expect(row!.id).toBe('f1')
  })

  it('returns null when object not found', async () => {
    const row = await queryFileByObjectId(db(), 'nonexistent', 'https://indexer.example.com')
    expect(row).toBeNull()
  })
})

describe('queryRecentFiles', () => {
  it('lists current files newest-added first, leaving out trashed, deleted and older versions', async () => {
    await insertFile(db(), makeFileRecord('old', { addedAt: 1000 }))
    await insertFile(db(), makeFileRecord('new', { addedAt: 3000 }))
    await insertFile(db(), makeFileRecord('trashed', { addedAt: 4000, trashedAt: 4500 }))
    await insertFile(db(), makeFileRecord('deleted', { addedAt: 5000, deletedAt: 5500 }))
    await insertFile(db(), makeFileRecord('v1', { name: 'doc.txt', addedAt: 6000, updatedAt: 1 }))
    await insertFile(db(), makeFileRecord('v2', { name: 'doc.txt', addedAt: 2000, updatedAt: 2 }))
    await insertFile(db(), makeFileRecord('thumb', { kind: 'thumb', addedAt: 7000 }))

    const rows = await queryRecentFiles(db(), INDEXER_URL, 10)
    expect(rows.map((r) => r.id)).toEqual(['new', 'v2', 'old'])
  })

  it('stops at the limit', async () => {
    for (let i = 0; i < 5; i++) await insertFile(db(), makeFileRecord(`f${i}`, { addedAt: i }))
    const rows = await queryRecentFiles(db(), INDEXER_URL, 2)
    expect(rows.map((r) => r.id)).toEqual(['f4', 'f3'])
  })

  it('refuses a limit that is negative or not a whole number', async () => {
    await expect(queryRecentFiles(db(), INDEXER_URL, -1)).rejects.toThrow('limit')
    await expect(queryRecentFiles(db(), INDEXER_URL, 2.5)).rejects.toThrow('limit')
  })

  it('takes a limit past the 32-bit range as given', async () => {
    for (let i = 0; i < 3; i++) await insertFile(db(), makeFileRecord(`f${i}`, { addedAt: i }))
    const rows = await queryRecentFiles(db(), INDEXER_URL, 2 ** 31)
    expect(rows).toHaveLength(3)
  })

  it('counts a file as uploaded only for an object on the indexer asked about', async () => {
    await insertFile(db(), makeFileRecord('here', { addedAt: 2 }))
    await insertFile(db(), makeFileRecord('elsewhere', { addedAt: 1 }))
    await insertObject(db(), makeLocalObject('here'))
    await insertObject(
      db(),
      makeLocalObject('elsewhere', { indexerURL: 'https://other.example.com' }),
    )

    const rows = await queryRecentFiles(db(), INDEXER_URL, 10)
    expect(rows.map((r) => [r.id, r.uploaded])).toEqual([
      ['here', 1],
      ['elsewhere', 0],
    ])
  })

  it('gives the folder path and whether the bytes are on this device', async () => {
    const dir = await insertDirectory(db(), 'Photos')
    await insertFile(db(), makeFileRecord('filed', { addedAt: 2 }), { directoryId: dir.id })
    await insertFile(db(), makeFileRecord('unfiled', { addedAt: 1 }))
    await upsertFsMeta(db(), { fileId: 'filed', size: 100, addedAt: 1, usedAt: 1 })

    const rows = await queryRecentFiles(db(), INDEXER_URL, 10)
    expect(rows.map((r) => [r.id, r.directoryPath, r.local])).toEqual([
      ['filed', 'Photos', 1],
      ['unfiled', null, 0],
    ])
  })

  it('lists a file sync brought here at the time the device that added it uploaded it, and one added here at its own time', async () => {
    // Added here at 5000 and uploaded at 5100.
    await insertFile(db(), makeFileRecord('mine', { addedAt: 5000 }))
    await insertObject(db(), makeLocalObject('mine', { createdAt: new Date(5100) }))
    // Uploaded elsewhere at 1000 and 3000, both synced here at 9000.
    await insertFile(db(), makeFileRecord('older', { addedAt: 9000 }))
    await insertObject(db(), makeLocalObject('older', { createdAt: new Date(1000) }))
    await insertFile(db(), makeFileRecord('newer', { addedAt: 9000 }))
    await insertObject(db(), makeLocalObject('newer', { createdAt: new Date(3000) }))

    await recordAddedElsewhere(db(), ['mine', 'older', 'newer'])

    const rows = await queryRecentFiles(db(), INDEXER_URL, 10)
    expect(rows.map((r) => [r.id, r.addedAt])).toEqual([
      ['mine', 5000],
      ['newer', 3000],
      ['older', 1000],
    ])
  })

  it("dates a file saved from a share link by when it was saved, not by the sharer's upload, here and on another device", async () => {
    // Saved on this device at 7000, pinning the sharer's object made at 1000.
    await insertFile(db(), makeFileRecord('saved-here', { createdAt: 7000, addedAt: 7000 }))
    await insertObject(db(), makeLocalObject('saved-here', { createdAt: new Date(1000) }))
    // Saved on another device at 6000 and synced here at 9000.
    await insertFile(db(), makeFileRecord('saved-there', { createdAt: 6000, addedAt: 9000 }))
    await insertObject(db(), makeLocalObject('saved-there', { createdAt: new Date(1000) }))

    await recordAddedElsewhere(db(), ['saved-here', 'saved-there'])

    const rows = await queryRecentFiles(db(), INDEXER_URL, 10)
    expect(rows.map((r) => [r.id, r.addedAt])).toEqual([
      ['saved-here', 7000],
      ['saved-there', 6000],
    ])
  })

  it('moves a synced file earlier when an older object of it arrives in a later sync, and never later', async () => {
    await insertFile(db(), makeFileRecord('synced', { addedAt: 9000 }))
    await insertObject(db(), makeLocalObject('synced', { createdAt: new Date(3000) }))
    await recordAddedElsewhere(db(), ['synced'])
    expect((await queryRecentFiles(db(), INDEXER_URL, 10))[0].addedAt).toBe(3000)

    await insertObject(
      db(),
      makeLocalObject('synced', {
        indexerURL: 'https://other.example.com',
        id: 'obj-synced-other',
        createdAt: new Date(1000),
      }),
    )
    await recordAddedElsewhere(db(), ['synced'])
    expect((await queryRecentFiles(db(), INDEXER_URL, 10))[0].addedAt).toBe(1000)

    // Losing that object leaves the earlier time in place.
    await deleteObject(db(), 'obj-synced-other', 'https://other.example.com')
    await recordAddedElsewhere(db(), ['synced'])
    expect((await queryRecentFiles(db(), INDEXER_URL, 10))[0].addedAt).toBe(1000)
  })

  it('marks a file updated when another version is live or trashed, also after a rename, and not for a same-named file trashed elsewhere or before it was added', async () => {
    const dir = await insertDirectory(db(), 'Work')
    await insertFile(db(), makeFileRecord('once', { addedAt: 1000 }))
    await insertFile(db(), makeFileRecord('v1', { name: 'doc.txt', addedAt: 1000, updatedAt: 1 }))
    await insertFile(db(), makeFileRecord('v2', { name: 'doc.txt', addedAt: 2000, updatedAt: 2 }))
    // An older version sync brought here already trashed, which takes a
    // stackId of its own. It was trashed after the newer one was added.
    await insertFile(
      db(),
      makeFileRecord('n1', { name: 'notes.txt', addedAt: 3000, updatedAt: 1, trashedAt: 3500 }),
    )
    await insertFile(db(), makeFileRecord('n2', { name: 'notes.txt', addedAt: 3000, updatedAt: 2 }))
    // A same-named file trashed from another folder is not a version of it.
    await insertFile(
      db(),
      makeFileRecord('o1', { name: 'other.txt', addedAt: 4000, updatedAt: 1 }),
      { directoryId: dir.id },
    )
    await trashFilesAndThumbnails(db(), ['o1'])
    await insertFile(db(), makeFileRecord('o2', { name: 'other.txt', addedAt: 4000, updatedAt: 2 }))
    // An older version trashed from the same folder is. w2 goes in before
    // w1 is trashed, since trashing a folder's last file removes the folder.
    const home = await insertDirectory(db(), 'Home')
    await insertFile(
      db(),
      makeFileRecord('w1', { name: 'plan.txt', addedAt: 4500, updatedAt: 1 }),
      { directoryId: home.id },
    )
    await insertFile(
      db(),
      makeFileRecord('w2', { name: 'plan.txt', addedAt: 4500, updatedAt: 2 }),
      { directoryId: home.id },
    )
    await trashFilesAndThumbnails(db(), ['w1'])
    // An edit renamed after its older version went to the trash.
    await insertFile(db(), makeFileRecord('r1', { name: 'draft.txt', addedAt: 5000, updatedAt: 1 }))
    await insertFile(db(), makeFileRecord('r2', { name: 'draft.txt', addedAt: 5000, updatedAt: 2 }))
    await trashFilesAndThumbnails(db(), ['r1'])
    await relocateAllFileVersions(db(), 'draft.txt', null, {
      name: 'final.txt',
      directoryId: null,
    })
    // A file trashed whole, then a new file of the same name added after.
    await insertFile(
      db(),
      makeFileRecord('m1', { name: 'report.pdf', addedAt: 100, updatedAt: 100 }),
    )
    await trashFilesAndThumbnails(db(), ['m1'])
    const later = Date.now() + 60_000
    await insertFile(
      db(),
      makeFileRecord('m2', { name: 'report.pdf', addedAt: later, updatedAt: later }),
    )

    const expected = [
      ['m2', 0],
      ['r2', 1],
      ['w2', 1],
      ['o2', 0],
      ['n2', 1],
      ['v2', 1],
      ['once', 0],
    ]
    const before = await queryRecentFiles(db(), INDEXER_URL, 10)
    expect(before.map((r) => [r.id, r.updated])).toEqual(expected)

    await trashFilesAndThumbnails(db(), ['v1'])
    const after = await queryRecentFiles(db(), INDEXER_URL, 10)
    expect(after.map((r) => [r.id, r.updated])).toEqual(expected)
  })
})
