import { TRASH_AUTO_PURGE_AGE } from '../../config'
import {
  deleteDirectoryAndTrashFiles,
  getOrCreateDirectoryAtPath,
  moveDirectory,
  queryDirectoryByPath,
  renameDirectory,
} from './directories'
import { insertFile, recalculateCurrentForGroups, relocateAllFileVersions } from './files'
import {
  applyPathChangesToArrivals,
  recordFolderDeletesRetrashed,
  recordFolderRestores,
  recordFolderRestoresOfTrashed,
  recordPathChanges,
  stampsInSavedOrder,
} from './pathChanges'
import { db, setupTestDb, teardownTestDb } from './test-setup'
import { restoreFilesAndThumbnails } from './trash'

beforeEach(setupTestDb)
afterEach(teardownTestDb)

const recordFolderChange = (path: string, toPath: string | null, at: number) =>
  recordPathChanges(db(), [{ path, toPath, at, file: false }])

/** A file made on this device, live in `folder`. */
async function madeHere(id: string, name: string, folder: string, updatedAt: number) {
  const directoryId = folder === '' ? null : (await getOrCreateDirectoryAtPath(db(), folder)).id
  await insertFile(
    db(),
    {
      id,
      name,
      type: 'text/plain',
      kind: 'file',
      size: 1,
      hash: `sha256:${id}`,
      createdAt: updatedAt,
      updatedAt,
      mediaAssetId: null,
      addedAt: updatedAt,
      trashedAt: null,
      deletedAt: null,
    },
    { directoryId },
  )
}

/**
 * A file another device made, written as sync-down writes it: live in
 * `folder` with its own stamp, and marked as added on another device.
 */
async function arrive(id: string, name: string, folder: string, updatedAt: number) {
  await madeHere(id, name, folder, updatedAt)
  await db().runAsync('UPDATE files SET addedElsewhereAt = ? WHERE id = ?', updatedAt, id)
}

/**
 * A version this device had in `folder` when a folder change stamped it
 * `stamp`, which it was saved at `saved` before.
 */
async function stampedByChange(
  id: string,
  name: string,
  folder: string,
  saved: number,
  stamp: number,
) {
  await arrive(id, name, folder, stamp)
  await db().runAsync(
    'UPDATE files SET restampedFrom = ?, restampedTo = ? WHERE id = ?',
    saved,
    stamp,
    id,
  )
}

type Row = {
  folder: string | null
  updatedAt: number
  trashedAt: number | null
  trashedFolder: string | null
  trashedFrom: string | null
}

async function row(id: string): Promise<Row> {
  const found = await db().getFirstAsync<Row>(
    `SELECT d.path AS folder, f.updatedAt, f.trashedAt, f.trashedFolder, f.trashedFrom
     FROM files f LEFT JOIN directories d ON d.id = f.directoryId WHERE f.id = ?`,
    id,
  )
  if (!found) throw new Error(`no row ${id}`)
  return found
}

describe('a folder change made here, applied to a file that arrives after it', () => {
  it('trashes a file another device made in a folder deleted here before it arrived', async () => {
    await arrive('kept', 'kept.txt', 'Docs', 1000)
    const dir = await queryDirectoryByPath(db(), 'Docs')
    await deleteDirectoryAndTrashFiles(db(), dir!.id)
    const deletedAt = (await row('kept')).trashedAt!
    await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

    const changed = await applyPathChangesToArrivals(db(), ['early'])

    expect(await row('early')).toMatchObject({
      trashedAt: deletedAt,
      trashedFolder: 'Docs',
      trashedFrom: 'Docs',
      updatedAt: deletedAt,
    })
    expect(changed.groups).toHaveLength(1)
  })

  it("restores another device's newer version as current where it arrived after the folder's delete", async () => {
    // The ids sort against save order, so a tie would make the older version current.
    await arrive('z-old', 'a.txt', 'Docs', 1000)
    const dir = await queryDirectoryByPath(db(), 'Docs')
    await deleteDirectoryAndTrashFiles(db(), dir!.id)
    const deletedAt = (await row('z-old')).trashedAt!
    await arrive('a-new', 'a.txt', 'Docs', deletedAt - 2000)
    await applyPathChangesToArrivals(db(), ['a-new'])

    expect(await row('a-new')).toMatchObject({ trashedAt: deletedAt, updatedAt: deletedAt + 1 })
    await restoreFilesAndThumbnails(db(), ['z-old', 'a-new'])
    expect(
      await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
    ).toEqual([{ id: 'a-new' }])
  })

  it("restores the version here as current where a version another device saved before it arrived after the folder's delete", async () => {
    // The ids sort against save order, so a tie would make the older version current.
    const saved = Date.now() - 2000
    await arrive('a-here', 'a.txt', 'Docs', saved)
    const dir = await queryDirectoryByPath(db(), 'Docs')
    await deleteDirectoryAndTrashFiles(db(), dir!.id)
    const deletedAt = (await row('a-here')).trashedAt!
    await arrive('z-late', 'a.txt', 'Docs', saved - 3000)
    await applyPathChangesToArrivals(db(), ['z-late'])

    expect(await row('z-late')).toMatchObject({ trashedAt: deletedAt, updatedAt: deletedAt - 1 })
    expect(await row('a-here')).toMatchObject({ trashedAt: deletedAt, updatedAt: deletedAt })
    await restoreFilesAndThumbnails(db(), ['a-here', 'z-late'])
    expect(
      await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
    ).toEqual([{ id: 'a-here' }])
  })

  it('orders two older versions that arrive in separate batches after a folder delete by when each was saved, and flags the one it moves up for sync', async () => {
    await arrive('kept', 'a.txt', 'Docs', 1000)
    const dir = await queryDirectoryByPath(db(), 'Docs')
    await deleteDirectoryAndTrashFiles(db(), dir!.id)
    const deletedAt = (await row('kept')).trashedAt!
    // The ids sort against save order.
    await arrive('a-newer', 'a.txt', 'Docs', deletedAt - 2000)
    await applyPathChangesToArrivals(db(), ['a-newer'])
    await db().runAsync(
      `INSERT INTO objects (fileId, indexerURL, id, slabs, encryptedDataKey, encryptedMetadataKey,
         encryptedMetadata, dataSignature, metadataSignature, createdAt, updatedAt, needsSyncUp)
       VALUES ('a-newer', 'https://indexer', 'o', '[]', '', '', '', '', '', 1, 1, 0)`,
    )
    await arrive('z-older', 'a.txt', 'Docs', deletedAt - 3000)
    await applyPathChangesToArrivals(db(), ['z-older'])

    expect(await row('kept')).toMatchObject({ trashedAt: deletedAt, updatedAt: deletedAt })
    expect(await row('z-older')).toMatchObject({ trashedAt: deletedAt, updatedAt: deletedAt + 1 })
    expect(await row('a-newer')).toMatchObject({ trashedAt: deletedAt, updatedAt: deletedAt + 2 })
    expect(
      await db().getFirstAsync<{ needsSyncUp: number }>(
        `SELECT needsSyncUp FROM objects WHERE fileId = 'a-newer'`,
      ),
    ).toEqual({ needsSyncUp: 1 })
    await restoreFilesAndThumbnails(db(), ['kept', 'a-newer', 'z-older'])
    expect(
      await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
    ).toEqual([{ id: 'a-newer' }])
  })

  it('moves a file another device made in a folder renamed or moved here before it arrived', async () => {
    await arrive('kept', 'kept.txt', 'Docs/inner', 1000)
    await arrive('other', 'other.txt', 'Work', 1000)
    const docs = await queryDirectoryByPath(db(), 'Docs')
    const before = Date.now()
    await renameDirectory(db(), docs!.id, 'Papers')
    await moveDirectory(db(), docs!.id, 'Work')
    await arrive('early', 'early.txt', 'Docs/inner', before - 5000)

    await applyPathChangesToArrivals(db(), ['early'])

    const early = await row('early')
    expect(early).toMatchObject({ folder: 'Work/Papers/inner', trashedAt: null })
    expect(early.updatedAt).toBeGreaterThanOrEqual(before)
  })

  it('keeps the version here current where a version another device saved before it arrives after a folder move', async () => {
    await stampedByChange('here', 'a.txt', 'Archive', 4000, 5000)
    await recordFolderChange('Docs', 'Archive', 5000)
    await arrive('late', 'a.txt', 'Docs', 3000)

    const changed = await applyPathChangesToArrivals(db(), ['late'], 6000)
    await recalculateCurrentForGroups(db(), changed.groups)

    expect(await row('late')).toMatchObject({ folder: 'Archive', updatedAt: 4999 })
    expect(await row('here')).toMatchObject({ folder: 'Archive', updatedAt: 5000 })
    expect(
      await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
    ).toEqual([{ id: 'here' }])
  })

  it('makes current a version another device saved after the version here and before a folder move, arriving after it', async () => {
    await stampedByChange('here', 'a.txt', 'Archive', 2000, 5000)
    await recordFolderChange('Docs', 'Archive', 5000)
    await arrive('late', 'a.txt', 'Docs', 3000)

    const changed = await applyPathChangesToArrivals(db(), ['late'], 6000)
    await recalculateCurrentForGroups(db(), changed.groups)

    expect(await row('late')).toMatchObject({ folder: 'Archive', updatedAt: 5001 })
    expect(await row('here')).toMatchObject({ folder: 'Archive', updatedAt: 5000 })
    expect(
      await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
    ).toEqual([{ id: 'late' }])
  })

  it.each([
    ['before', 'here', -5000],
    ['after', 'late', -1000],
  ])(
    'after a folder rename, a version another device saved %s the version here arrives and %s is current',
    async (_when, current, offset) => {
      const saved = Date.now() - 2000
      await arrive('here', 'a.txt', 'Docs', saved)
      const docs = await queryDirectoryByPath(db(), 'Docs')
      await renameDirectory(db(), docs!.id, 'Archive')
      await arrive('late', 'a.txt', 'Docs', saved + 2000 + offset)

      const changed = await applyPathChangesToArrivals(db(), ['late'])
      await recalculateCurrentForGroups(db(), changed.groups)

      expect(await row('late')).toMatchObject({ folder: 'Archive', trashedAt: null })
      expect(
        await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
      ).toEqual([{ id: current }])
    },
  )

  it('puts a version that arrives after a folder move between the two versions here it was saved between, and moves the newer one up for sync', async () => {
    await stampedByChange('first', 'a.txt', 'Archive', 1000, 4999)
    await stampedByChange('second', 'a.txt', 'Archive', 3000, 5000)
    await db().runAsync(
      `INSERT INTO objects (fileId, indexerURL, id, slabs, encryptedDataKey, encryptedMetadataKey,
         encryptedMetadata, dataSignature, metadataSignature, createdAt, updatedAt, needsSyncUp)
       VALUES ('second', 'https://indexer', 'o', '[]', '', '', '', '', '', 1, 1, 0)`,
    )
    await recordFolderChange('Docs', 'Archive', 5000)
    await arrive('late', 'a.txt', 'Docs', 2000)

    const changed = await applyPathChangesToArrivals(db(), ['late'], 6000)
    await recalculateCurrentForGroups(db(), changed.groups)

    expect(await row('first')).toMatchObject({ updatedAt: 4999 })
    expect(await row('late')).toMatchObject({ folder: 'Archive', updatedAt: 5000 })
    expect(await row('second')).toMatchObject({ updatedAt: 5001 })
    expect(
      await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
    ).toEqual([{ id: 'second' }])
    expect(
      await db().getFirstAsync<{ needsSyncUp: number }>(
        `SELECT needsSyncUp FROM objects WHERE fileId = 'second'`,
      ),
    ).toEqual({ needsSyncUp: 1 })
  })

  it('orders two older versions that arrive in separate batches after a folder move by when each was saved', async () => {
    await stampedByChange('moved', 'a.txt', 'Archive', 1000, 5000)
    await recordFolderChange('Docs', 'Archive', 5000)
    // The ids sort against save order.
    await arrive('a-newer', 'a.txt', 'Docs', 4000)
    await recalculateCurrentForGroups(
      db(),
      (await applyPathChangesToArrivals(db(), ['a-newer'], 6000)).groups,
    )
    await arrive('z-older', 'a.txt', 'Docs', 3000)
    await recalculateCurrentForGroups(
      db(),
      (await applyPathChangesToArrivals(db(), ['z-older'], 6000)).groups,
    )

    expect(await row('moved')).toMatchObject({ folder: 'Archive', updatedAt: 5000 })
    expect(await row('z-older')).toMatchObject({ folder: 'Archive', updatedAt: 5001 })
    expect(await row('a-newer')).toMatchObject({ folder: 'Archive', updatedAt: 5002 })
    expect(
      await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
    ).toEqual([{ id: 'a-newer' }])
  })

  it.each([
    ['before', 500],
    ['between', 2000],
  ])(
    'keeps the version here current after two folder renames where a version another device saved %s its two versions arrives',
    async (_when, saved) => {
      await arrive('first', 'a.txt', 'Docs', 1000)
      await arrive('second', 'a.txt', 'Docs', 3000)
      await renameDirectory(db(), (await queryDirectoryByPath(db(), 'Docs'))!.id, 'Papers')
      await renameDirectory(db(), (await queryDirectoryByPath(db(), 'Papers'))!.id, 'Notes')
      await arrive('late', 'a.txt', 'Docs', saved)

      const changed = await applyPathChangesToArrivals(db(), ['late'])
      await recalculateCurrentForGroups(db(), changed.groups)

      const newestFirst = await db().getAllAsync<{ id: string; current: number }>(
        `SELECT f.id, f.current FROM files f JOIN directories d ON d.id = f.directoryId
       WHERE d.path = 'Notes' ORDER BY f.updatedAt DESC`,
      )
      expect(newestFirst).toEqual(
        saved < 1000
          ? [
              { id: 'second', current: 1 },
              { id: 'first', current: 0 },
              { id: 'late', current: 0 },
            ]
          : [
              { id: 'second', current: 1 },
              { id: 'late', current: 0 },
              { id: 'first', current: 0 },
            ],
      )
    },
  )

  it("keeps a file renamed to a.txt after its folder's rename current where another device's older a.txt arrives, saved after the renamed file's bytes", async () => {
    await arrive('renamed', 'b.txt', 'Docs', 1000)
    await renameDirectory(db(), (await queryDirectoryByPath(db(), 'Docs'))!.id, 'Papers')
    const papers = (await queryDirectoryByPath(db(), 'Papers'))!.id
    await relocateAllFileVersions(db(), 'b.txt', papers, { name: 'a.txt', directoryId: papers })
    const renamedAt = (await row('renamed')).updatedAt
    await arrive('late', 'a.txt', 'Docs', 2000)

    const changed = await applyPathChangesToArrivals(db(), ['late'])
    await recalculateCurrentForGroups(db(), changed.groups)

    expect(await row('renamed')).toMatchObject({ folder: 'Papers', updatedAt: renamedAt })
    expect((await row('late')).folder).toBe('Papers')
    expect(
      await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
    ).toEqual([{ id: 'renamed' }])
  })

  it("leaves this device's own older version where its stamp put it when it comes back from sync after a rename of its folder to the same name", async () => {
    await arrive('older', 'a.txt', 'Docs', 1000)
    await arrive('newer', 'a.txt', 'Docs', 3000)
    await renameDirectory(db(), (await queryDirectoryByPath(db(), 'Docs'))!.id, 'Docs')
    const stamped = (await row('older')).updatedAt

    const changed = await applyPathChangesToArrivals(db(), ['older'])
    await recalculateCurrentForGroups(db(), changed.groups)

    expect((await row('older')).updatedAt).toBe(stamped)
    expect(
      await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
    ).toEqual([{ id: 'newer' }])
  })

  it('keeps the later of two arrivals current where moves of different length bring them to one path', async () => {
    await recordFolderChange('A', 'B', 5000)
    await recordFolderChange('B', 'C', 6000)
    await arrive('a-old', 'f.txt', 'B', 3000)
    await arrive('b-new', 'f.txt', 'A', 4000)

    const changed = await applyPathChangesToArrivals(db(), ['a-old', 'b-new'], 7000)
    await recalculateCurrentForGroups(db(), changed.groups)

    expect(await row('b-new')).toMatchObject({ folder: 'C', updatedAt: 6000 })
    expect(await row('a-old')).toMatchObject({ folder: 'C', updatedAt: 5999 })
    expect(
      await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
    ).toEqual([{ id: 'b-new' }])
  })

  it('keeps a file made after the change where it arrived', async () => {
    await arrive('kept', 'kept.txt', 'Docs', 1000)
    const dir = await queryDirectoryByPath(db(), 'Docs')
    await deleteDirectoryAndTrashFiles(db(), dir!.id)
    const deletedAt = (await row('kept')).trashedAt!
    await arrive('late', 'late.txt', 'Docs', deletedAt + 5000)

    const changed = await applyPathChangesToArrivals(db(), ['late'])

    expect(await row('late')).toMatchObject({
      folder: 'Docs',
      trashedAt: null,
      updatedAt: deletedAt + 5000,
    })
    expect(changed.groups).toEqual([])
  })

  it('keeps a file another device made in a folder deleted here and then restored, arriving after', async () => {
    await arrive('kept', 'kept.txt', 'Docs', 1000)
    const dir = await queryDirectoryByPath(db(), 'Docs')
    await deleteDirectoryAndTrashFiles(db(), dir!.id)
    const deletedAt = (await row('kept')).trashedAt!
    await restoreFilesAndThumbnails(db(), ['kept'])
    await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

    const changed = await applyPathChangesToArrivals(db(), ['early'])

    expect(await row('early')).toMatchObject({ folder: 'Docs', trashedAt: null })
    expect(changed.groups).toEqual([])
  })

  it.each([
    ['moved', 'Papers'],
    ['deleted', null],
  ])(
    "keeps both of another device's versions of a file where they arrived when one was saved before the folder was %s and one after",
    async (_change, toPath) => {
      await recordFolderChange('Docs', toPath, 5000)
      await arrive('old', 'a.txt', 'Docs', 3000)
      await arrive('new', 'a.txt', 'Docs', 7000)

      const changed = await applyPathChangesToArrivals(db(), ['old', 'new'], 8000)

      expect(await row('old')).toMatchObject({ folder: 'Docs', trashedAt: null, updatedAt: 3000 })
      expect(await row('new')).toMatchObject({ folder: 'Docs', trashedAt: null, updatedAt: 7000 })
      expect(changed.groups).toEqual([])
    },
  )

  it('keeps a version saved before a folder move where it arrived when a version of it saved after the move is already there', async () => {
    await recordFolderChange('Docs', 'Papers', 5000)
    await arrive('new', 'a.txt', 'Docs', 7000)
    await applyPathChangesToArrivals(db(), ['new'], 8000)
    await arrive('old', 'a.txt', 'Docs', 3000)

    const changed = await applyPathChangesToArrivals(db(), ['old'], 8000)

    expect(await row('old')).toMatchObject({ folder: 'Docs', updatedAt: 3000 })
    expect(changed.groups).toEqual([])
  })

  it('moves both versions of a file that arrive together, saved before the folder move', async () => {
    await recordFolderChange('Docs', 'Papers', 5000)
    await arrive('older', 'a.txt', 'Docs', 3000)
    await arrive('newer', 'a.txt', 'Docs', 4000)

    await applyPathChangesToArrivals(db(), ['older', 'newer'], 8000)

    expect(await row('older')).toMatchObject({ folder: 'Papers', updatedAt: 4999 })
    expect(await row('newer')).toMatchObject({ folder: 'Papers', updatedAt: 5000 })
  })

  it('moves a version saved before a folder move where a file of its name was made on this device at that path after the move', async () => {
    await recordFolderChange('Docs', 'Papers', 5000)
    await madeHere('new', 'a.txt', 'Docs', 7000)
    await arrive('late', 'a.txt', 'Docs', 3000)

    await applyPathChangesToArrivals(db(), ['late'], 8000)

    expect(await row('late')).toMatchObject({ folder: 'Papers', updatedAt: 5000 })
    expect(await row('new')).toMatchObject({ folder: 'Docs', updatedAt: 7000 })
  })

  it('moves a version saved before a folder move past a file of its name that a later folder move brought to that path, itself saved before the first move', async () => {
    // Docs became Papers at 5000 and Old became Docs at 9000, with an a.txt saved at 2000.
    await recordFolderChange('Docs', 'Papers', 5000)
    await recordFolderChange('Old', 'Docs', 9000)
    await stampedByChange('other', 'a.txt', 'Docs', 2000, 9000)
    await arrive('late', 'a.txt', 'Docs', 3000)

    await applyPathChangesToArrivals(db(), ['late'], 10_000)

    expect(await row('late')).toMatchObject({ folder: 'Papers', updatedAt: 5000 })
    expect(await row('other')).toMatchObject({ folder: 'Docs', updatedAt: 9000 })
  })

  describe('a folder inside another, deleted and then restored', () => {
    /** Docs/Sub holds `inner` and Docs holds `outer`, and Docs/Sub is deleted. */
    async function deleteSub() {
      await arrive('inner', 'inner.txt', 'Docs/Sub', 1000)
      await arrive('outer', 'outer.txt', 'Docs', 1000)
      const sub = await queryDirectoryByPath(db(), 'Docs/Sub')
      await deleteDirectoryAndTrashFiles(db(), sub!.id)
      return (await row('inner')).trashedAt!
    }

    it('keeps a file another device made in it where the folder above was deleted between its delete and its restore', async () => {
      const deletedAt = await deleteSub()
      const docs = await queryDirectoryByPath(db(), 'Docs')
      await deleteDirectoryAndTrashFiles(db(), docs!.id)
      await restoreFilesAndThumbnails(db(), ['inner'])
      await arrive('early', 'early.txt', 'Docs/Sub', deletedAt - 5000)

      const changed = await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('inner')).toMatchObject({ folder: 'Docs/Sub', trashedAt: null })
      expect(await row('early')).toMatchObject({
        folder: 'Docs/Sub',
        trashedAt: null,
        updatedAt: deletedAt - 5000,
      })
      expect(changed.groups).toEqual([])
    })

    it('keeps a file another device made in it where the folder above was renamed between its delete and its restore', async () => {
      const deletedAt = await deleteSub()
      const docs = await queryDirectoryByPath(db(), 'Docs')
      await renameDirectory(db(), docs!.id, 'Papers')
      await restoreFilesAndThumbnails(db(), ['inner'])
      await arrive('early', 'early.txt', 'Docs/Sub', deletedAt - 5000)

      const changed = await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('inner')).toMatchObject({ folder: 'Docs/Sub', trashedAt: null })
      expect(await row('early')).toMatchObject({ folder: 'Docs/Sub', trashedAt: null })
      expect(changed.groups).toEqual([])
    })

    it('moves a file another device made in it with a rename of the folder above made after its restore', async () => {
      const deletedAt = await deleteSub()
      await restoreFilesAndThumbnails(db(), ['inner'])
      const docs = await queryDirectoryByPath(db(), 'Docs')
      await renameDirectory(db(), docs!.id, 'Papers')
      await arrive('early', 'early.txt', 'Docs/Sub', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('inner')).toMatchObject({ folder: 'Papers/Sub', trashedAt: null })
      expect(await row('early')).toMatchObject({ folder: 'Papers/Sub', trashedAt: null })
    })

    it('trashes a file another device made in it where it was deleted again after its restore', async () => {
      const deletedAt = await deleteSub()
      await restoreFilesAndThumbnails(db(), ['inner'])
      const sub = await queryDirectoryByPath(db(), 'Docs/Sub')
      await deleteDirectoryAndTrashFiles(db(), sub!.id)
      const again = (await row('inner')).trashedAt!
      await arrive('early', 'early.txt', 'Docs/Sub', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('early')).toMatchObject({ trashedAt: again, trashedFolder: 'Docs/Sub' })
    })

    it('keeps a file another device made in it where one file of it was restored, the folder above was renamed, and the rest of it was restored after', async () => {
      await arrive('second', 'second.txt', 'Docs/Sub', 1000)
      const deletedAt = await deleteSub()
      await restoreFilesAndThumbnails(db(), ['inner'])
      const docs = await queryDirectoryByPath(db(), 'Docs')
      await renameDirectory(db(), docs!.id, 'Papers')
      await restoreFilesAndThumbnails(db(), ['second'])
      await arrive('early', 'early.txt', 'Docs/Sub', deletedAt - 5000)

      const changed = await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('inner')).toMatchObject({ folder: 'Papers/Sub', trashedAt: null })
      expect(await row('second')).toMatchObject({ folder: 'Docs/Sub', trashedAt: null })
      expect(await row('early')).toMatchObject({ folder: 'Docs/Sub', trashedAt: null })
      expect(changed.groups).toEqual([])
    })

    it("trashes a file another device made in it with the folder above, deleted here after another device's restore of it and before that restore arrived", async () => {
      await recordFolderChange('Docs/Sub', null, 5000)
      await recordFolderChange('Docs', null, 7000)
      await recordFolderRestores(db(), [
        { path: 'Docs/Sub', at: 5000, restoredAt: 6000, elsewhere: true },
      ])
      await arrive('early', 'early.txt', 'Docs/Sub', 3000)

      await applyPathChangesToArrivals(db(), ['early'], 8000)

      expect(await row('early')).toMatchObject({ trashedAt: 7000, trashedFolder: 'Docs' })
    })

    it("keeps a file another device made in it where the folder above was deleted here before another device's restore of it", async () => {
      await recordFolderChange('Docs/Sub', null, 5000)
      await recordFolderChange('Docs', null, 7000)
      await recordFolderRestores(db(), [
        { path: 'Docs/Sub', at: 5000, restoredAt: 7500, elsewhere: true },
      ])
      await arrive('early', 'early.txt', 'Docs/Sub', 3000)

      await applyPathChangesToArrivals(db(), ['early'], 8000)

      expect(await row('early')).toMatchObject({ folder: 'Docs/Sub', trashedAt: null })
    })

    it('keeps a file another device made in it where a change of the folder above was recorded after its restore with an earlier time', async () => {
      await recordFolderChange('Docs/Sub', null, 5000)
      await recordFolderRestores(db(), [{ path: 'Docs/Sub', at: 5000, restoredAt: 8000 }])
      await recordFolderChange('Docs', 'Papers', 7000)
      await arrive('early', 'early.txt', 'Docs/Sub', 3000)

      await applyPathChangesToArrivals(db(), ['early'], 9000)

      expect(await row('early')).toMatchObject({ folder: 'Docs/Sub', trashedAt: null })
    })

    it("moves a file another device made in it with a rename of the folder above made after another device's restore of it, where a change recorded later has an earlier time", async () => {
      await recordFolderChange('Docs/Sub', null, 100)
      await recordFolderChange('Docs', 'Work', 300)
      await recordFolderChange('Other', 'Elsewhere', 150)
      await recordFolderRestores(db(), [
        { path: 'Docs/Sub', at: 100, restoredAt: 200, elsewhere: true },
      ])
      await arrive('early', 'early.txt', 'Docs/Sub', 50)

      await applyPathChangesToArrivals(db(), ['early'], 400)

      expect(await row('early')).toMatchObject({ folder: 'Work/Sub', trashedAt: null })
    })

    it('keeps a file another device made in it where its delete is older than the trash keeps a file and the delete of the folder above, made before its restore, is not', async () => {
      const now = 100 * TRASH_AUTO_PURGE_AGE
      const deletedAt = now - TRASH_AUTO_PURGE_AGE - 1000
      await recordFolderChange('Docs/Sub', null, deletedAt)
      await recordFolderChange('Docs', null, now - TRASH_AUTO_PURGE_AGE + 5000)
      await recordFolderRestores(db(), [
        { path: 'Docs/Sub', at: deletedAt, restoredAt: now - TRASH_AUTO_PURGE_AGE + 6000 },
      ])
      // Recording another change drops what is older than the trash keeps a file.
      await recordFolderChange('Other', null, now)
      await arrive('early', 'early.txt', 'Docs/Sub', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'], now)

      expect(await row('early')).toMatchObject({ folder: 'Docs/Sub', trashedAt: null })
    })

    it('gives a batch recorded after its restore a number above the restore, once the batches before are dropped for age', async () => {
      const now = 100 * TRASH_AUTO_PURGE_AGE
      await recordFolderChange('Docs/Sub', null, now)
      await recordFolderChange('Other', null, now - 2 * TRASH_AUTO_PURGE_AGE)
      await recordFolderRestores(db(), [{ path: 'Docs/Sub', at: now, restoredAt: now + 500 }])
      await recordFolderChange('Docs', 'Papers', now + 1000)
      await arrive('early', 'early.txt', 'Docs/Sub', now - 5000)

      await applyPathChangesToArrivals(db(), ['early'], now + 2000)

      expect(
        await db().getAllAsync(
          'SELECT path, batch, restoredBatch FROM path_changes ORDER BY batch',
        ),
      ).toEqual([
        { path: 'Docs/Sub', batch: 1, restoredBatch: 2 },
        { path: 'Docs', batch: 3, restoredBatch: null },
      ])
      expect(await row('early')).toMatchObject({ folder: 'Papers/Sub' })
    })
  })

  it("counts a folder restored when another device's later version puts a file its delete trashed back where it was", async () => {
    await arrive('kept', 'kept.txt', 'Docs', 1000)
    const dir = await queryDirectoryByPath(db(), 'Docs')
    await deleteDirectoryAndTrashFiles(db(), dir!.id)
    const deletedAt = (await row('kept')).trashedAt!
    await recordFolderRestoresOfTrashed(db(), [
      { id: 'kept', name: 'kept.txt', directory: 'Docs', updatedAt: deletedAt + 1000 },
    ])
    await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

    await applyPathChangesToArrivals(db(), ['early'])

    expect(await row('early')).toMatchObject({ folder: 'Docs', trashedAt: null })
  })

  it.each(['kept (restored).txt', 'kept (restored 2).txt', 'kept (restored 10).txt'])(
    "counts a folder restored when another device's restore named a file its delete trashed %s, its name being taken",
    async (name) => {
      await arrive('kept', 'kept.txt', 'Docs', 1000)
      const dir = await queryDirectoryByPath(db(), 'Docs')
      await deleteDirectoryAndTrashFiles(db(), dir!.id)
      const deletedAt = (await row('kept')).trashedAt!
      await recordFolderRestoresOfTrashed(db(), [
        { id: 'kept', name, directory: 'Docs', updatedAt: deletedAt + 1000 },
      ])
      await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('early')).toMatchObject({ folder: 'Docs', trashedAt: null })
    },
  )

  it("does not count a folder restored when another device's later version of a file its delete trashed is in another folder or under another name", async () => {
    await arrive('kept', 'kept.txt', 'Docs', 1000)
    const dir = await queryDirectoryByPath(db(), 'Docs')
    await deleteDirectoryAndTrashFiles(db(), dir!.id)
    const deletedAt = (await row('kept')).trashedAt!
    await recordFolderRestoresOfTrashed(db(), [
      { id: 'kept', name: 'kept.txt', directory: 'Papers', updatedAt: deletedAt + 1000 },
      { id: 'kept', name: 'renamed.txt', directory: 'Docs', updatedAt: deletedAt + 1000 },
      { id: 'kept', name: 'kept (restored 1).txt', directory: 'Docs', updatedAt: deletedAt + 1000 },
      { id: 'kept', name: 'kept (restored).md', directory: 'Docs', updatedAt: deletedAt + 1000 },
    ])
    await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

    await applyPathChangesToArrivals(db(), ['early'])

    expect(await row('early')).toMatchObject({ trashedAt: deletedAt, trashedFolder: 'Docs' })
  })

  describe('a folder deleted here whose files another device then trashed with its own delete', () => {
    /** Another device's later trashed version of `id`, as sync-down writes it over the trashed row. */
    async function trashedElsewhere(id: string, trashedFolder: string, trashedAt: number) {
      await recordFolderDeletesRetrashed(db(), [{ id, trashedFolder, trashedAt }])
      await db().runAsync(
        'UPDATE files SET trashedFolder = ?, trashedAt = ?, updatedAt = ? WHERE id = ?',
        trashedFolder,
        trashedAt,
        trashedAt,
        id,
      )
    }

    /** Deletes `folder` here and answers the time of the delete. */
    async function deleteHere(folder: string, id: string): Promise<number> {
      const dir = await queryDirectoryByPath(db(), folder)
      await deleteDirectoryAndTrashFiles(db(), dir!.id)
      return (await row(id)).trashedAt!
    }

    it("keeps a file another device made in it once it is restored here from the other device's delete of it", async () => {
      await arrive('kept', 'kept.txt', 'Docs', 1000)
      const deletedAt = await deleteHere('Docs', 'kept')
      await trashedElsewhere('kept', 'Docs', deletedAt + 1000)
      await restoreFilesAndThumbnails(db(), ['kept'])
      await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('early')).toMatchObject({ folder: 'Docs', trashedAt: null })
    })

    it("keeps a file another device made in it once it is restored here from the other device's delete of the folder above", async () => {
      await arrive('kept', 'kept.txt', 'Work/Docs', 1000)
      const deletedAt = await deleteHere('Work/Docs', 'kept')
      await trashedElsewhere('kept', 'Work', deletedAt + 1000)
      await restoreFilesAndThumbnails(db(), ['kept'])
      await arrive('early', 'early.txt', 'Work/Docs', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('early')).toMatchObject({ folder: 'Work/Docs', trashedAt: null })
    })

    it('keeps a file another device made in it once a third delete of it by another device is restored here', async () => {
      await arrive('kept', 'kept.txt', 'Docs', 1000)
      const deletedAt = await deleteHere('Docs', 'kept')
      await trashedElsewhere('kept', 'Docs', deletedAt + 1000)
      await trashedElsewhere('kept', 'Docs', deletedAt + 2000)
      await restoreFilesAndThumbnails(db(), ['kept'])
      await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('early')).toMatchObject({ folder: 'Docs', trashedAt: null })
    })

    it("keeps a file another device made in it once another device restores it from the other device's delete", async () => {
      await arrive('kept', 'kept.txt', 'Docs', 1000)
      const deletedAt = await deleteHere('Docs', 'kept')
      await trashedElsewhere('kept', 'Docs', deletedAt + 1000)
      await recordFolderRestoresOfTrashed(db(), [
        { id: 'kept', name: 'kept.txt', directory: 'Docs', updatedAt: deletedAt + 2000 },
      ])
      await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('early')).toMatchObject({ folder: 'Docs', trashedAt: null })
    })

    it("trashes a file another device made in it into the other device's trash entry while that is in the trash", async () => {
      await arrive('kept', 'kept.txt', 'Work/Docs', 1000)
      const deletedAt = await deleteHere('Work/Docs', 'kept')
      await trashedElsewhere('kept', 'Work', deletedAt + 1000)
      await arrive('early', 'early.txt', 'Work/Docs', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('early')).toMatchObject({
        trashedAt: deletedAt + 1000,
        trashedFolder: 'Work',
        trashedFrom: 'Work/Docs',
      })
    })

    it('keeps a file another device made in it once a file the other device did not trash is restored here', async () => {
      await arrive('kept', 'kept.txt', 'Docs', 1000)
      await arrive('left', 'left.txt', 'Docs', 1000)
      const deletedAt = await deleteHere('Docs', 'kept')
      await trashedElsewhere('kept', 'Docs', deletedAt + 1000)
      await restoreFilesAndThumbnails(db(), ['left'])
      await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('early')).toMatchObject({ folder: 'Docs', trashedAt: null })
    })

    it.each([
      ['a folder inside it', 'Docs/Sub'],
      ['a folder its file was moved to', 'Other'],
    ])(
      "leaves its delete as it is where the other device's delete was of %s",
      async (_what, trashedFolder) => {
        await arrive('kept', 'kept.txt', 'Docs', 1000)
        await arrive('inner', 'inner.txt', 'Docs/Sub', 1000)
        const deletedAt = await deleteHere('Docs', 'kept')
        await trashedElsewhere('inner', trashedFolder, deletedAt + 1000)
        await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

        await applyPathChangesToArrivals(db(), ['early'])

        expect(await row('early')).toMatchObject({ trashedAt: deletedAt, trashedFolder: 'Docs' })

        await restoreFilesAndThumbnails(db(), ['inner'])
        await arrive('early2', 'early2.txt', 'Docs', deletedAt - 5000)
        await applyPathChangesToArrivals(db(), ['early2'])

        expect(await row('early2')).toMatchObject({ trashedAt: deletedAt, trashedFolder: 'Docs' })
      },
    )

    it('takes the entry trashed last where two other devices each deleted it and each took some of its files', async () => {
      await arrive('kept', 'kept.txt', 'Docs', 1000)
      await arrive('other', 'other.txt', 'Docs', 1000)
      const deletedAt = await deleteHere('Docs', 'kept')
      await recordFolderDeletesRetrashed(db(), [
        { id: 'kept', trashedFolder: 'Docs', trashedAt: deletedAt + 2000 },
        { id: 'other', trashedFolder: 'Docs', trashedAt: deletedAt + 1000 },
      ])
      await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('early')).toMatchObject({ trashedAt: deletedAt + 2000 })
    })

    it('keeps the entry trashed last where the earlier of two other deletes of it arrives after the later', async () => {
      await arrive('kept', 'kept.txt', 'Docs', 1000)
      await arrive('other', 'other.txt', 'Docs', 1000)
      const deletedAt = await deleteHere('Docs', 'kept')
      await trashedElsewhere('kept', 'Docs', deletedAt + 2000)
      await trashedElsewhere('other', 'Docs', deletedAt + 1000)
      await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('early')).toMatchObject({ trashedAt: deletedAt + 2000 })
    })

    it('leaves its delete as it is for a restore of a folder of its name trashed at another time', async () => {
      await arrive('kept', 'kept.txt', 'Docs', 1000)
      const deletedAt = await deleteHere('Docs', 'kept')
      await trashedElsewhere('kept', 'Docs', deletedAt + 1000)
      await recordFolderRestores(db(), [
        { path: 'Docs', at: deletedAt + 500, restoredAt: deletedAt + 3000 },
      ])
      await arrive('early', 'early.txt', 'Docs', deletedAt - 5000)

      await applyPathChangesToArrivals(db(), ['early'])

      expect(await row('early')).toMatchObject({ trashedAt: deletedAt + 1000 })
    })
  })

  it('applies a rename and then a delete in the order they were made', async () => {
    await recordFolderChange('Docs', 'Papers', 5000)
    await recordFolderChange('Papers', null, 6000)
    await arrive('early', 'early.txt', 'Docs', 4000)

    await applyPathChangesToArrivals(db(), ['early'], 7000)

    expect(await row('early')).toMatchObject({
      trashedAt: 6000,
      trashedFolder: 'Papers',
      trashedFrom: 'Papers',
    })
    expect(await queryDirectoryByPath(db(), 'Docs')).not.toBeNull()
  })

  it('ignores a change older than the trash keeps a file, and drops it once another is recorded', async () => {
    const now = 100 * TRASH_AUTO_PURGE_AGE
    const old = now - TRASH_AUTO_PURGE_AGE - 1
    await recordFolderChange('Docs', null, old)
    await arrive('early', 'early.txt', 'Docs', old - 1000)

    await applyPathChangesToArrivals(db(), ['early'], now)
    expect((await row('early')).trashedAt).toBeNull()

    await recordFolderChange('Other', null, now)
    const kept = await db().getAllAsync<{ path: string }>('SELECT path FROM path_changes')
    expect(kept).toEqual([{ path: 'Other' }])
  })

  it("moves another device's older version of a file moved here, and trashes one of a file deleted here", async () => {
    await recordPathChanges(db(), [
      { path: 'Docs/a.txt', toPath: 'Work/b.txt', at: 5000, file: true },
      { path: 'c.txt', toPath: null, at: 5000, file: true },
    ])
    await arrive('a-edit', 'a.txt', 'Docs', 4000)
    await arrive('c-edit', 'c.txt', '', 4000)

    await applyPathChangesToArrivals(db(), ['a-edit', 'c-edit'], 7000)

    const a = await db().getFirstAsync<{ name: string }>(
      "SELECT name FROM files WHERE id = 'a-edit'",
    )
    expect(a?.name).toBe('b.txt')
    expect(await row('a-edit')).toMatchObject({ folder: 'Work', trashedAt: null, updatedAt: 5000 })
    expect(await row('c-edit')).toMatchObject({ trashedAt: 5000, trashedFolder: null })
  })

  it.each([
    ['moved', 'Work/b.txt'],
    ['deleted', null],
  ])(
    "keeps both of another device's versions of a file where they arrived when one was saved before the file was %s here and one after",
    async (_change, toPath) => {
      await recordPathChanges(db(), [{ path: 'Docs/a.txt', toPath, at: 5000, file: true }])
      await arrive('a-edit', 'a.txt', 'Docs', 4000)
      await arrive('a-later', 'a.txt', 'Docs', 6000)

      const changed = await applyPathChangesToArrivals(db(), ['a-edit', 'a-later'], 7000)

      const names = await db().getAllAsync('SELECT id, name FROM files ORDER BY id')
      expect(names).toEqual([
        { id: 'a-edit', name: 'a.txt' },
        { id: 'a-later', name: 'a.txt' },
      ])
      expect(await row('a-edit')).toMatchObject({ folder: 'Docs', trashedAt: null })
      expect(await row('a-later')).toMatchObject({ folder: 'Docs', trashedAt: null })
      expect(changed.groups).toEqual([])
    },
  )

  it('applies the changes of one batch together, the deepest folder deciding', async () => {
    // B left A for Y, and A was renamed X: what was in A/B is in Y/B.
    await recordPathChanges(db(), [
      { path: 'A', toPath: 'X', at: 6000, file: false },
      { path: 'A/B', toPath: 'Y/B', at: 5000, file: false },
    ])
    await arrive('inner', 'f.txt', 'A/B', 4000)
    await arrive('outer', 'g.txt', 'A', 4000)

    await applyPathChangesToArrivals(db(), ['inner', 'outer'], 7000)

    expect(await row('inner')).toMatchObject({ folder: 'Y/B', updatedAt: 5000 })
    expect(await row('outer')).toMatchObject({ folder: 'X', updatedAt: 6000 })
  })

  it('moves a file another device put in a folder deleted here before it with a later move of a folder above it of the same batch', async () => {
    // A/B was deleted at 5000 and A renamed X at 7000, and the file came to A/B at 6000.
    await recordPathChanges(db(), [
      { path: 'A', toPath: 'X', at: 7000, file: false },
      { path: 'A/B', toPath: null, at: 5000, file: false },
    ])
    await arrive('between', 'f.txt', 'A/B', 6000)

    await applyPathChangesToArrivals(db(), ['between'], 8000)

    expect(await row('between')).toMatchObject({ folder: 'X/B', trashedAt: null, updatedAt: 7000 })
  })

  it('leaves a file in Docs2 where it is after a change to Docs', async () => {
    await recordFolderChange('Docs', null, 5000)
    await arrive('elsewhere', 'a.txt', 'Docs2', 4000)
    const changed = await applyPathChangesToArrivals(db(), ['elsewhere', 'missing'], 6000)
    expect(changed.groups).toEqual([])
    expect(await row('elsewhere')).toMatchObject({ folder: 'Docs2', trashedAt: null })
  })
})

describe('stampsInSavedOrder', () => {
  const stamps = (
    there: [id: string, updatedAt: number, saved: number][],
    arriving: [id: string, updatedAt: number][],
    at: number,
  ) =>
    Object.fromEntries(
      stampsInSavedOrder(
        there.map(([id, updatedAt, saved]) => ({ id, updatedAt, saved })),
        arriving.map(([id, updatedAt]) => ({ id, updatedAt })),
        at,
      ),
    )

  it('stamps a version arriving where no other is with the time of the change', () => {
    expect(stamps([], [['late', 3000]], 5000)).toEqual({ late: 5000 })
  })

  it('stamps versions arriving together one apart, the later saved on top', () => {
    expect(
      stamps(
        [],
        [
          ['old', 3000],
          ['new', 4000],
        ],
        5000,
      ),
    ).toEqual({ new: 5000, old: 4999 })
  })

  it('puts a version saved after every version there on top of them', () => {
    expect(
      stamps(
        [
          ['b', 5000, 2000],
          ['a', 4999, 1000],
        ],
        [['late', 3000]],
        5000,
      ),
    ).toEqual({ late: 5001 })
  })

  it('puts a version saved before every version there under them, moving none', () => {
    expect(
      stamps(
        [
          ['b', 5000, 3000],
          ['a', 4999, 2000],
        ],
        [['late', 1000]],
        5000,
      ),
    ).toEqual({ late: 4998 })
  })

  it('puts a version just under the next newer one where the stamps there are far apart', () => {
    expect(stamps([['b', 4600, 3000]], [['late', 1000]], 5000)).toEqual({ late: 4599 })
  })

  it('moves the versions above an arriving one up where it takes the stamp of the first of them', () => {
    expect(
      stamps(
        [
          ['c', 5000, 4000],
          ['b', 4999, 3000],
          ['a', 4998, 1000],
        ],
        [['late', 2000]],
        5000,
      ),
    ).toEqual({ late: 4999, b: 5000, c: 5001 })
  })

  it('leaves a version saved after the change above an arriving one', () => {
    expect(stamps([['later', 7000, 7000]], [['late', 3000]], 5000)).toEqual({ late: 5000 })
  })

  it('puts a version under one there that was saved at the time of the change', () => {
    expect(stamps([['there', 5000, 5000]], [['late', 3000]], 5000)).toEqual({ late: 4999 })
  })

  it('leaves the versions there in the order of their stamps where the one stamped higher was saved first', () => {
    const there: [string, number, number][] = [
      ['moved', 5000, 1000],
      ['other', 3000, 3000],
    ]
    expect(stamps(there, [['late', 500]], 5000)).toEqual({ late: 2999 })
    expect(stamps(there, [['late', 2000]], 5000)).toEqual({ late: 2999 })
    expect(stamps(there, [['late', 2999]], 5000)).toEqual({ late: 3000, other: 3001 })
    expect(stamps(there, [['late', 4000]], 5000)).toEqual({ late: 5001 })
  })

  it('puts a version under one there that was saved at the same stamp', () => {
    expect(stamps([['there', 5000, 3000]], [['late', 3000]], 5000)).toEqual({ late: 4999 })
  })

  it('moves neither of two versions there that share a stamp where the arriving one goes on top', () => {
    expect(
      stamps(
        [
          ['a', 5000, 1000],
          ['b', 5000, 2000],
        ],
        [['late', 3000]],
        5000,
      ),
    ).toEqual({ late: 5001 })
  })

  it('over random stacks keeps the versions there in order, lowers none, gives no arriving or moved version a stamp another has, and puts each arriving version under the lowest version there not saved before it', () => {
    let seed = 7
    const random = (below: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % below
    }
    for (let round = 0; round < 5000; round++) {
      const there = Array.from({ length: random(5) }, (_, i) => {
        const saved = random(120)
        return { id: `t${random(9)}${i}`, saved, updatedAt: saved + (random(3) ? random(60) : 0) }
      })
      const arriving = Array.from({ length: 1 + random(3) }, (_, i) => ({
        id: `a${random(9)}${i}`,
        updatedAt: random(101),
      }))
      const placed = stampsInSavedOrder(there, arriving, 100)
      const stampOf = (r: { id: string; updatedAt: number }) => placed.get(r.id) ?? r.updatedAt
      const under = (a: [number, string], b: [number, string]) =>
        a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
      for (const a of arriving) expect(stampOf(a)).toBeGreaterThan(a.updatedAt)
      for (const x of there) {
        expect(stampOf(x)).toBeGreaterThanOrEqual(x.updatedAt)
        for (const y of there) {
          if (under([x.updatedAt, x.id], [y.updatedAt, y.id])) {
            expect(under([stampOf(x), x.id], [stampOf(y), y.id])).toBe(true)
          }
        }
      }
      const all = [...there, ...arriving]
      for (const id of placed.keys()) {
        expect(all.filter((r) => stampOf(r) === placed.get(id))).toHaveLength(1)
      }
      // Each arriving version is under the lowest version there not saved
      // before it and every version above that one, and over the rest.
      const lowestFirst = [...there].sort((x, y) =>
        under([x.updatedAt, x.id], [y.updatedAt, y.id]) ? -1 : 1,
      )
      for (const a of arriving) {
        const first = lowestFirst.findIndex((r) => r.saved >= a.updatedAt)
        lowestFirst.forEach((r, i) => {
          expect(stampOf(a) < stampOf(r)).toBe(first !== -1 && i >= first)
        })
      }
    }
  })

  it('stamps an arriving version above its own stamp where that is the time of the change', () => {
    expect(stamps([], [['late', 5000]], 5000)).toEqual({ late: 5001 })
  })
})
