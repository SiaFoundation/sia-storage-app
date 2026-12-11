import {
  deleteDirectoryAndTrashFiles,
  getOrCreateDirectoryAtPath,
  queryDirectoryByPath,
  renameDirectory,
} from './directories'
import { insertFile, recalculateCurrentForGroups } from './files'
import { insertImport } from './imports'
import {
  applyPathChangesToArrivals,
  recordFolderDeletesRetrashed,
  recordFolderRestoresOfTrashed,
  stampShellSave,
} from './pathChanges'
import type { ProviderBatch } from '../../types/provider'
import { applyProviderBatch } from './providerBatch'
import { db, setupTestDb, teardownTestDb } from './test-setup'
import {
  restoreFilesAndThumbnails,
  tombstoneFilesAndThumbnails,
  trashFilesAndThumbnails,
} from './trash'
import { OLDER_VERSION_TRASH_AGE } from '../../config'

beforeEach(setupTestDb)
afterEach(teardownTestDb)

async function file(id: string, path: string, updatedAt: number) {
  const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null
  const directoryId = folder ? (await getOrCreateDirectoryAtPath(db(), folder)).id : null
  await insertFile(
    db(),
    {
      id,
      name: path.slice(path.lastIndexOf('/') + 1),
      type: 'text/plain',
      kind: 'file',
      size: 1,
      hash: `sha256:${id}`,
      createdAt: 1000,
      updatedAt,
      mediaAssetId: null,
      addedAt: 1000,
      trashedAt: null,
      deletedAt: null,
    },
    { directoryId },
  )
}

type Row = {
  path: string
  updatedAt: number
  current: number
  trashedAt: number | null
  trashedFolder: string | null
}

async function row(id: string): Promise<Row> {
  const found = await db().getFirstAsync<Row>(
    `SELECT CASE WHEN f.trashedAt IS NULL THEN coalesce(d.path || '/', '') || f.name
       ELSE 'trash:' || coalesce(nullif(f.trashedFrom, '') || '/', '') || f.name END AS path,
       f.updatedAt, f.current, f.trashedAt, f.trashedFolder
     FROM files f LEFT JOIN directories d ON d.id = f.directoryId WHERE f.id = ?`,
    id,
  )
  if (!found) throw new Error(`no row ${id}`)
  return found
}

const apply = (
  files: ProviderBatch['files'],
  folders: ProviderBatch['folders'] = [],
  now = 50_000,
) => applyProviderBatch(db(), { files, folders }, now)

const everything = () => db().getAllAsync('SELECT * FROM files ORDER BY id')

describe('applyProviderBatch', () => {
  it('places every version of a file at its path with the time, and keeps a later one', async () => {
    await file('a', 'a.txt', 1000)
    await file('a2', 'a.txt', 2000)
    await file('b', 'b.txt', 9000)

    const done = await apply([
      { id: 'a', to: 'Docs/c.txt', at: 5000 },
      { id: 'b', to: 'd.txt', at: 5000 },
    ])

    expect(done.files).toEqual(['applied', 'newer'])
    expect(await row('a2')).toMatchObject({ path: 'Docs/c.txt', updatedAt: 5000, current: 1 })
    expect(await row('a')).toMatchObject({ path: 'Docs/c.txt', updatedAt: 4999, current: 0 })
    expect(await row('b')).toMatchObject({ path: 'b.txt', updatedAt: 9000 })
  })

  it('takes a file out of the trash for a later move, and leaves it there for an earlier one', async () => {
    await file('a', 'a.txt', 1000)
    await file('b', 'b.txt', 1000)
    await trashFilesAndThumbnails(db(), ['a', 'b'], { trashedAt: 3000 })

    await apply([
      { id: 'a', to: 'a2.txt', at: 5000 },
      { id: 'b', to: 'b2.txt', at: 2000 },
    ])

    expect(await row('a')).toMatchObject({ path: 'a2.txt', trashedAt: null, updatedAt: 5000 })
    expect((await row('b')).path).toBe('trash:b.txt')
  })

  it('keeps a folder renamed to a name with spaces around it as one folder, by its id', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('c', 'c.txt', 1000)
    const id = (await queryDirectoryByPath(db(), 'A'))?.id

    await apply([{ id: 'c', to: ' B /c.txt', at: 5000 }], [{ from: 'A', to: ' B ', at: 5000 }])

    expect(await queryDirectoryByPath(db(), 'B')).toMatchObject({ id })
    expect(await db().getAllAsync('SELECT path FROM directories')).toEqual([{ path: 'B' }])
    expect((await row('a')).path).toBe('B/a.txt')
    expect((await row('c')).path).toBe('B/c.txt')
  })

  it.each<[string, ProviderBatch['files'], ProviderBatch['folders'], Record<string, string>]>([
    [
      'a folder moved to it',
      [],
      [{ from: 'A', to: '...', at: 5000 }],
      { a: '%2E%2E%2E/a.txt', x: '%2E%2E%2E/X/x.txt' },
    ],
    [
      'a folder moved to it with an entry for its file',
      [{ id: 'a', to: '.../a.txt', at: 5000 }],
      [{ from: 'A', to: '...', at: 5000 }],
      { a: '%2E%2E%2E/a.txt', x: '%2E%2E%2E/X/x.txt' },
    ],
    [
      'a folder in a folder renamed to it',
      [],
      [{ from: 'A/X', to: 'A/ ', at: 5000 }],
      { a: 'A/a.txt', x: 'A/%20/x.txt' },
    ],
    [
      'a folder entry from a path with it',
      [],
      [{ from: 'A/...', to: 'C', at: 5000 }],
      { a: 'A/a.txt', x: 'A/X/x.txt' },
    ],
    [
      'a file moved into a folder of that name',
      [{ id: 'x', to: 'A/.../x.txt', at: 5000 }],
      [],
      { a: 'A/a.txt', x: 'A/%2E%2E%2E/x.txt' },
    ],
  ])(
    'stores a folder name that cleans to nothing percent-encoded, for %s, and applies every entry',
    async (_, files, folders, paths) => {
      await file('a', 'A/a.txt', 1000)
      await file('x', 'A/X/x.txt', 1000)
      await file('b', 'b.txt', 1000)

      const done = await apply([...files, { id: 'b', to: 'y.txt', at: 5000 }], folders)

      expect(done.files).toEqual([...files.map(() => 'applied'), 'applied'])
      for (const [id, path] of Object.entries(paths)) expect((await row(id)).path).toBe(path)
      expect((await row('b')).path).toBe('y.txt')
    },
  )

  it('keeps the id of a folder moved to a name that cleans to nothing, and finds it there on a later batch', async () => {
    await file('a', 'A/a.txt', 1000)
    const id = (await queryDirectoryByPath(db(), 'A'))?.id

    await apply([], [{ from: 'A', to: '...', at: 5000 }])
    await apply([], [{ from: '...', to: 'B', at: 6000 }])

    expect(await queryDirectoryByPath(db(), 'B')).toMatchObject({ id })
    expect((await row('a')).path).toBe('B/a.txt')
  })

  it.each([
    ['A first', ['A', 'B']],
    ['B first', ['B', 'A']],
  ])(
    'gives two folders moved to one path the id of the first by old path, with %s',
    async (_, order) => {
      await file('a', 'A/a.txt', 1000)
      await file('b', 'B/b.txt', 1000)
      const id = (await queryDirectoryByPath(db(), 'A'))?.id

      await apply(
        [],
        order.map((from) => ({ from, to: 'C', at: 5000 })),
      )

      expect(await queryDirectoryByPath(db(), 'C')).toMatchObject({ id })
      expect((await row('a')).path).toBe('C/a.txt')
      expect((await row('b')).path).toBe('C/b.txt')
    },
  )

  describe('for a file with an older version the daily pass trashed', () => {
    // `trashOlderVersions` trashes a version a day or more after the one that replaced it.
    const PASS = 2000 + OLDER_VERSION_TRASH_AGE
    beforeEach(async () => {
      await file('a', 'a.txt', 1000)
      await file('a2', 'a.txt', 2000)
      await trashFilesAndThumbnails(db(), ['a'], { trashedAt: PASS, aboveOwn: true })
    })
    const older = { path: 'trash:a.txt', trashedAt: PASS, updatedAt: 1001 }

    it('leaves the older version in the trash for a move of the file', async () => {
      const done = await apply([{ id: 'a', to: 'b.txt', at: PASS + 10 }])

      expect(done.files).toEqual(['applied'])
      expect(await row('a2')).toMatchObject({ path: 'b.txt', updatedAt: PASS + 10, current: 1 })
      expect(await row('a')).toMatchObject(older)
    })

    it("takes out of the trash only the versions trashed with the file's newest, where the delete of the file carries an earlier time than the pass", async () => {
      await apply([{ id: 'a', to: null, at: PASS - 10 }])
      expect(await row('a2')).toMatchObject({ path: 'trash:a.txt', trashedAt: PASS - 10 })

      const done = await apply([{ id: 'a', to: 'a.txt', at: PASS + 10 }])

      expect(done.files).toEqual(['applied'])
      expect(await row('a2')).toMatchObject({ path: 'a.txt', trashedAt: null })
      expect(await row('a')).toMatchObject(older)
    })

    it('answers missing for a move of the file once its own trash was deleted for good, and leaves the older version in the trash', async () => {
      await trashFilesAndThumbnails(db(), ['a2'], { trashedAt: PASS + 10 })
      await tombstoneFilesAndThumbnails(db(), ['a2'])

      const done = await apply([{ id: 'a', to: 'b.txt', at: Date.now() + 10_000 }])

      expect(done.files).toEqual(['missing'])
      expect(await row('a')).toMatchObject(older)
    })
  })

  it('takes out of the trash every version one delete trashed, where a folder deleted with the file held only some of them', async () => {
    await file('a', 'a.txt', 1000)
    await file('a2', 'a.txt', 2000)
    const dir = await getOrCreateDirectoryAtPath(db(), 'A')
    await db().runAsync('UPDATE files SET directoryId = ? WHERE id = ?', dir.id, 'a2')
    await apply([{ id: 'a', to: null, at: 5000 }], [{ from: 'A', to: null, at: 5000 }])
    expect(await row('a')).toMatchObject({ trashedAt: 5000, trashedFolder: null })
    expect(await row('a2')).toMatchObject({ trashedAt: 5000, trashedFolder: 'A' })

    await apply([{ id: 'a', to: 'A/x.txt', at: 9000 }])

    expect(await row('a')).toMatchObject({ path: 'A/x.txt', trashedAt: null })
    expect(await row('a2')).toMatchObject({ path: 'A/x.txt', trashedAt: null })
  })

  it('swaps two files and two folders, with no order between the entries', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('b', 'B/b.txt', 1000)
    const ids = [await queryDirectoryByPath(db(), 'A'), await queryDirectoryByPath(db(), 'B')]

    await apply(
      [
        { id: 'a', to: 'A/b.txt', at: 5000 },
        { id: 'b', to: 'B/a.txt', at: 5000 },
      ],
      [
        { from: 'A', to: 'B', at: 5000 },
        { from: 'B', to: 'A', at: 5000 },
      ],
    )

    expect((await row('a')).path).toBe('A/b.txt')
    expect((await row('b')).path).toBe('B/a.txt')
    expect((await queryDirectoryByPath(db(), 'B'))?.id).toBe(ids[0]?.id)
    expect((await queryDirectoryByPath(db(), 'A'))?.id).toBe(ids[1]?.id)
  })

  it("moves a folder's files the batch does not name, and keeps a later one at the old path", async () => {
    await file('peer', 'Docs/inner/p.txt', 3000)
    await file('late', 'Docs/l.txt', 9000)

    await apply([], [{ from: 'Docs', to: 'Work/Docs', at: 5000 }])

    expect(await row('peer')).toMatchObject({ path: 'Work/Docs/inner/p.txt', updatedAt: 5000 })
    expect(await row('late')).toMatchObject({ path: 'Docs/l.txt', updatedAt: 9000 })
  })

  it('moves a file put in a folder after the folder was deleted with a later move of a folder above it', async () => {
    await file('peer', 'A/B/p.txt', 6000)

    await apply(
      [],
      [
        { from: 'A/B', to: null, at: 5000 },
        { from: 'A', to: 'X', at: 7000 },
      ],
    )

    expect(await row('peer')).toMatchObject({ path: 'X/B/p.txt', updatedAt: 7000 })
  })

  it('moves and deletes folders without reaching a folder whose name differs only in letter case', async () => {
    await file('peer', 'G2/G3/p.txt', 9000)
    await file('a', 'g2/G3/a.txt', 1000)
    await file('b', 'g7/b.txt', 1000)
    await getOrCreateDirectoryAtPath(db(), 'G7/E')

    await apply(
      [
        { id: 'a', to: 'G15/G3/a.txt', at: 5000 },
        { id: 'b', to: null, at: 5000 },
      ],
      [
        { from: 'g2', to: 'G15', at: 5000 },
        { from: 'g7', to: null, at: 5000 },
      ],
    )

    expect(await row('a')).toMatchObject({ path: 'G15/G3/a.txt', updatedAt: 5000 })
    expect(await row('peer')).toMatchObject({ path: 'G2/G3/p.txt', updatedAt: 9000 })
    expect((await row('b')).path).toBe('trash:g7/b.txt')
    const folders = await db().getAllAsync<{ path: string }>(
      'SELECT path FROM directories ORDER BY path',
    )
    expect(folders.map((f) => f.path)).toEqual(['G15', 'G15/G3', 'G2', 'G2/G3', 'G7', 'G7/E'])
  })

  it("trashes a folder's files as one entry, a file deleted with it at its time included", async () => {
    await file('a', 'Docs/a.txt', 1000)
    await file('b', 'Docs/sub/b.txt', 1000)
    await file('late', 'Docs/l.txt', 9000)

    await apply([{ id: 'a', to: null, at: 5000 }], [{ from: 'Docs', to: null, at: 5000 }])

    for (const id of ['a', 'b']) {
      expect(await row(id)).toMatchObject({ trashedAt: 5000, trashedFolder: 'Docs' })
    }
    expect((await row('late')).path).toBe('Docs/l.txt')
  })

  it.each<[string, ProviderBatch['folders'], string | null]>([
    ['deleted at the same time', [{ from: 'A/C', to: null, at: 5000 }], 'A/C'],
    ['deleted at another time', [{ from: 'A/C', to: null, at: 4000 }], null],
    [
      'moved out of a folder deleted at the same time',
      [
        { from: 'A', to: null, at: 5000 },
        { from: 'A/C', to: 'D', at: 5000 },
      ],
      null,
    ],
    [
      'deleted at the same time inside a folder that was renamed',
      [
        { from: 'A', to: 'B', at: 5000 },
        { from: 'A/C', to: null, at: 5000 },
      ],
      'A/C',
    ],
  ])(
    "puts a file deleted by its own entry in its folder's trash entry only where the folder's record stands for the file's, with the folder %s",
    async (_, folders, entry) => {
      await file('x', 'A/C/x.txt', 1000)
      await file('above', 'A/t.txt', 1000)

      await apply([{ id: 'x', to: null, at: 5000 }], folders)

      expect(await row('x')).toMatchObject({ trashedAt: 5000, trashedFolder: entry })
      expect(
        await db().getAllAsync(`SELECT path FROM path_changes WHERE file = 1 ORDER BY path`),
      ).toEqual(entry === null ? [{ path: 'A/C/x.txt' }] : [])
    },
  )

  it('keeps the trash entry of a deleted folder named f0 apart from that of a file deleted by itself at the same time', async () => {
    await file('x', 'x.txt', 1000)
    await file('in', 'f0/in.txt', 1000)

    await apply([{ id: 'x', to: null, at: 5000 }], [{ from: 'f0', to: null, at: 5000 }])

    expect(await row('x')).toMatchObject({ trashedAt: 5000, trashedFolder: null })
    expect(await row('in')).toMatchObject({ trashedAt: 5000, trashedFolder: 'f0' })
  })

  it.each([
    ['the outer folder first', ['A', 'A/B']],
    ['the inner folder first', ['A/B', 'A']],
  ])(
    'trashes a file deleted with two folders it was in, one inside the other, in the entry of the inner one, sent with %s',
    async (_, order) => {
      await file('x', 'A/B/x.txt', 1000)
      await file('beside', 'A/B/s.txt', 1000)
      await file('above', 'A/t.txt', 1000)

      await apply(
        [{ id: 'x', to: null, at: 5000 }],
        order.map((from) => ({ from, to: null, at: 5000 })),
      )

      expect(await row('x')).toMatchObject({ trashedAt: 5000, trashedFolder: 'A/B' })
      expect(await row('beside')).toMatchObject({ trashedAt: 5000, trashedFolder: 'A/B' })
      expect(await row('above')).toMatchObject({ trashedAt: 5000, trashedFolder: 'A' })
    },
  )

  it.each([
    ['before', 2000, 'here'],
    ['after', 4000, 'peer'],
  ])(
    "keeps the version saved last current where another device's version saved %s the one a file entry moved arrives after the move",
    async (_when, saved, current) => {
      await file('here', 'a.txt', 3000)

      await apply([{ id: 'here', to: 'b.txt', at: 5000 }])
      await file('peer', 'a.txt', saved)
      const changed = await applyPathChangesToArrivals(db(), ['peer'], 60_000)
      await recalculateCurrentForGroups(db(), changed.groups)

      expect((await row('peer')).path).toBe('b.txt')
      expect(
        await db().getAllAsync<{ id: string }>('SELECT id FROM files WHERE current = 1'),
      ).toEqual([{ id: current }])
    },
  )

  it("trashes a version another device saved after the one here on top of it, where the one here went through its folder's rename and then a file entry's delete", async () => {
    await file('here', 'Docs/a.txt', 3000)
    await renameDirectory(db(), (await queryDirectoryByPath(db(), 'Docs'))!.id, 'Papers')
    const deletedAt = (await row('here')).updatedAt + 1000

    await apply([{ id: 'here', to: null, at: deletedAt }], [], deletedAt + 1000)
    await file('peer', 'Papers/a.txt', 4000)
    await applyPathChangesToArrivals(db(), ['peer'], deletedAt + 2000)

    const trashed = await db().getAllAsync<{ id: string }>(
      'SELECT id FROM files WHERE trashedAt = ? ORDER BY updatedAt DESC',
      deletedAt,
    )
    expect(trashed.map((r) => r.id)).toEqual(['peer', 'here'])
  })

  it.each([
    ['before', 2000, ['here', 'peer']],
    ['after', 4000, ['peer', 'here']],
  ])(
    "trashes another device's version saved %s the one a file entry deleted, in the order the two were saved",
    async (_when, saved, newestFirst) => {
      await file('here', 'a.txt', 3000)

      await apply([{ id: 'here', to: null, at: 5000 }])
      await file('peer', 'a.txt', saved)
      await applyPathChangesToArrivals(db(), ['peer'], 60_000)

      const trashed = await db().getAllAsync<{ id: string }>(
        'SELECT id FROM files WHERE trashedAt = 5000 ORDER BY updatedAt DESC',
      )
      expect(trashed.map((r) => r.id)).toEqual(newestFirst)
    },
  )

  it("keeps the order of a folder's versions in the trash where the one stamped higher was saved first", async () => {
    await file('moved', 'Docs/a.txt', 1000)
    await db().runAsync(
      `UPDATE files SET updatedAt = 4000, restampedFrom = 1000, restampedTo = 4000 WHERE id = 'moved'`,
    )
    await file('other', 'Docs/a.txt', 3000)

    await apply([], [{ from: 'Docs', to: null, at: 5000 }])

    const trashed = await db().getAllAsync<{ id: string }>(
      'SELECT id FROM files WHERE trashedAt = 5000 ORDER BY updatedAt DESC',
    )
    expect(trashed.map((r) => r.id)).toEqual(['moved', 'other'])
  })

  it('leaves two files a batch swapped where it put them when they come back from sync', async () => {
    await file('a', 'a.txt', 1000)
    await file('b', 'b.txt', 1000)

    await apply([
      { id: 'a', to: 'b.txt', at: 5000 },
      { id: 'b', to: 'a.txt', at: 5000 },
    ])
    await applyPathChangesToArrivals(db(), ['a', 'b'], 60_000)

    expect(await row('a')).toMatchObject({ path: 'b.txt', updatedAt: 5000 })
    expect(await row('b')).toMatchObject({ path: 'a.txt', updatedAt: 5000 })
  })

  it('answers each file entry on its own, one the library does not have included, and applies a folder entry it does not have', async () => {
    await file('a', 'a.txt', 1000)

    const done = await apply(
      [
        { id: 'gone', to: 'x.txt', at: 5000 },
        { id: 'a', to: 'Nowhere/a.txt', at: 5000 },
      ],
      [{ from: 'Nowhere', to: null, at: 4000 }],
    )

    expect(done.files).toEqual(['missing', 'applied'])
    expect((await row('a')).path).toBe('Nowhere/a.txt')
  })

  it("drops the delete record of a folder a file entry takes a version out of back into it, so another device's older file in it stays", async () => {
    await file('kept', 'Docs/kept.txt', 1000)
    await deleteDirectoryAndTrashFiles(db(), (await queryDirectoryByPath(db(), 'Docs'))!.id)
    const deletedAt = (await row('kept')).trashedAt!

    await apply(
      [{ id: 'kept', to: 'Docs/kept.txt', at: deletedAt + 10_000 }],
      [],
      deletedAt + 20_000,
    )
    await file('early', 'Docs/early.txt', deletedAt - 5000)
    await applyPathChangesToArrivals(db(), ['early'], deletedAt + 30_000)

    expect(await row('kept')).toMatchObject({ path: 'Docs/kept.txt', trashedAt: null })
    expect(await row('early')).toMatchObject({ path: 'Docs/early.txt', trashedAt: null })
  })

  it("keeps the delete record of a folder a file entry takes a version out of to another folder, which another device's older file and older version of the file arriving there still follow into its trash entry", async () => {
    await file('kept', 'Docs/kept.txt', 1000)
    await file('o', 'Docs/o.txt', 1000)
    await deleteDirectoryAndTrashFiles(db(), (await queryDirectoryByPath(db(), 'Docs'))!.id)
    const deletedAt = (await row('kept')).trashedAt!

    await apply(
      [{ id: 'kept', to: 'Work/kept.txt', at: deletedAt + 10_000 }],
      [],
      deletedAt + 20_000,
    )
    await file('early', 'Docs/early.txt', deletedAt - 5000)
    await file('kept0', 'Docs/kept.txt', 500)
    await applyPathChangesToArrivals(db(), ['early', 'kept0'], deletedAt + 30_000)

    expect(await row('kept')).toMatchObject({ path: 'Work/kept.txt', trashedAt: null })
    expect((await row('early')).path).toBe('trash:Docs/early.txt')
    expect((await row('o')).path).toBe('trash:Docs/o.txt')
    expect((await row('kept0')).path).toBe('trash:Docs/kept.txt')
  })

  it('records only the folder for files a folder entry moves to the same place at the same time, which an older file and a put there still follow', async () => {
    await file('a', 'Docs/a.txt', 1000)
    await file('b', 'Docs/b.txt', 1000)

    await apply(
      [
        { id: 'a', to: 'Work/a.txt', at: 5000 },
        { id: 'b', to: 'Elsewhere/b.txt', at: 5000 },
      ],
      [{ from: 'Docs', to: 'Work', at: 5000 }],
    )
    const work = (await queryDirectoryByPath(db(), 'Work'))!.id
    const putStamp = await stampShellSave(
      db(),
      { name: 'a.txt', directoryId: work },
      { at: 2000, baseId: 'a' },
    )
    await file('peer', 'Docs/a.txt', 3000)
    await applyPathChangesToArrivals(db(), ['peer'], 6000)

    expect(
      await db().getAllAsync('SELECT path, toPath, file FROM path_changes ORDER BY path'),
    ).toEqual([
      { path: 'Docs', toPath: 'Work', file: 0 },
      { path: 'Docs/b.txt', toPath: 'Elsewhere/b.txt', file: 1 },
    ])
    expect(await row('peer')).toMatchObject({ path: 'Work/a.txt', updatedAt: 5001 })
    expect(putStamp).toBe(5002)
  })

  it("keeps a file renamed onto another name current over another device's older file of that name that follows an earlier rename of their folder", async () => {
    await file('b', 'Docs/b.txt', 1000)
    await apply([], [{ from: 'Docs', to: 'Work', at: 5000 }])
    await apply([{ id: 'b', to: 'Work/a.txt', at: 7000 }])

    await file('peer', 'Docs/a.txt', 3000)
    const followed = await applyPathChangesToArrivals(db(), ['peer'], 8000)
    await recalculateCurrentForGroups(db(), followed.groups)

    expect(await row('peer')).toMatchObject({ path: 'Work/a.txt', current: 0 })
    expect(await row('b')).toMatchObject({ path: 'Work/a.txt', current: 1 })
  })

  it('places a version stamped with the entry time at the path the entry names, where a folder move took it away', async () => {
    await file('a', 'Docs/a.txt', 7000)

    await apply([{ id: 'a', to: 'Docs/a.txt', at: 7000 }], [{ from: 'Docs', to: 'Work', at: 6000 }])

    expect((await row('a')).path).toBe('Docs/a.txt')
  })

  // A move every version the library has is later than records nothing, so
  // the order the two reach the library in decides where the older one ends.
  it("takes another device's older version along with a move every other version was later than where it arrives first, and leaves it at the old path where it arrives after", async () => {
    await file('late', 'a.txt', 9000)
    await file('first', 'a.txt', 4000)
    await file('late2', 'c.txt', 9000)

    const done = await apply([
      { id: 'late', to: 'b.txt', at: 5000 },
      { id: 'late2', to: 'd.txt', at: 5000 },
    ])
    await file('after', 'c.txt', 4000)
    await applyPathChangesToArrivals(db(), ['after'], 60_000)

    expect(done.files).toEqual(['applied', 'newer'])
    expect(await row('first')).toMatchObject({ path: 'b.txt', updatedAt: 5000 })
    expect(await row('after')).toMatchObject({ path: 'c.txt', updatedAt: 4000 })
    expect((await row('late2')).path).toBe('c.txt')
  })

  it("leaves a file live where another device's restore to another folder, made between its trash and a delete sent for it, arrives after the delete", async () => {
    await file('a', 'a.txt', 1000)
    await trashFilesAndThumbnails(db(), ['a'], { trashedAt: 3000 })

    await apply([{ id: 'a', to: null, at: 5000 }])
    expect(await row('a')).toMatchObject({ path: 'trash:a.txt', updatedAt: 3000 })
    // The restore as sync-down writes it, its stamp being later than the row's.
    const other = await getOrCreateDirectoryAtPath(db(), 'Other')
    await db().runAsync(
      `UPDATE files SET trashedAt = NULL, trashedFrom = NULL, trashedFolder = NULL,
         directoryId = ?, updatedAt = 4000 WHERE id = 'a'`,
      other.id,
    )
    await applyPathChangesToArrivals(db(), ['a'], 60_000)

    expect(await row('a')).toMatchObject({ path: 'Other/a.txt', trashedAt: null })
  })
})

describe('a file a batch deleted by itself and that was restored', () => {
  beforeEach(async () => {
    await file('a', 'Docs/a.txt', 1000)
    await apply([{ id: 'a', to: null, at: 5000 }])
  })

  const olderArrives = async () => {
    await file('older', 'Docs/a.txt', 500)
    const followed = await applyPathChangesToArrivals(db(), ['older'], 9000)
    await recalculateCurrentForGroups(db(), followed.groups)
  }

  it("keeps another device's older version that arrives after a restore in the app", async () => {
    await restoreFilesAndThumbnails(db(), ['a'])

    await olderArrives()

    expect(await row('a')).toMatchObject({ path: 'Docs/a.txt', current: 1 })
    expect(await row('older')).toMatchObject({ path: 'Docs/a.txt', trashedAt: null })
  })

  it("keeps another device's older version that arrives after a later batch put the file back", async () => {
    await apply([{ id: 'a', to: 'Docs/a.txt', at: 7000 }])

    await olderArrives()

    expect(await row('a')).toMatchObject({ path: 'Docs/a.txt', current: 1 })
    expect(await row('older')).toMatchObject({ path: 'Docs/a.txt', trashedAt: null })
  })

  it("keeps another device's older version that arrives after another device's restore", async () => {
    await recordFolderRestoresOfTrashed(db(), [
      { id: 'a', name: 'a.txt', directory: 'Docs', updatedAt: 6000 },
    ])

    await olderArrives()

    expect(await row('older')).toMatchObject({ path: 'Docs/a.txt', trashedAt: null })
  })

  it("trashes another device's older version that arrives while the file is still in the trash", async () => {
    await olderArrives()

    expect(await row('older')).toMatchObject({ path: 'trash:Docs/a.txt', trashedAt: 5000 })
  })

  describe("where another device's later delete took the file in the trash", () => {
    /** Another device's later trashed version of the file, as sync-down writes it over the trashed row. */
    async function trashedElsewhere(trashedFolder: string | null, trashedAt: number, id = 'a') {
      await recordFolderDeletesRetrashed(db(), [{ id, trashedFolder, trashedAt }])
      await db().runAsync(
        'UPDATE files SET trashedFolder = ?, trashedAt = ?, updatedAt = ? WHERE id = ?',
        trashedFolder,
        trashedAt,
        trashedAt,
        id,
      )
    }

    it.each([
      ['the file by itself', null],
      ['its folder', 'Docs'],
    ])(
      "keeps another device's older version that arrives after a restore in the app, the other delete being of %s",
      async (_what, trashedFolder) => {
        await trashedElsewhere(trashedFolder, 6000)
        await restoreFilesAndThumbnails(db(), ['a'])

        await olderArrives()

        expect(await row('a')).toMatchObject({ path: 'Docs/a.txt', current: 1 })
        expect(await row('older')).toMatchObject({ path: 'Docs/a.txt', trashedAt: null })
      },
    )

    it("keeps another device's older version that arrives after another device's restore", async () => {
      await trashedElsewhere('Docs', 6000)
      await recordFolderRestoresOfTrashed(db(), [
        { id: 'a', name: 'a.txt', directory: 'Docs', updatedAt: 7000 },
      ])

      await olderArrives()

      expect(await row('older')).toMatchObject({ path: 'Docs/a.txt', trashedAt: null })
    })

    it.each([
      ['the file by itself', null],
      ['its folder', 'Docs'],
    ])(
      "trashes another device's older version that arrives while the file is in the trash into the other delete's entry, that being of %s",
      async (_what, trashedFolder) => {
        await trashedElsewhere(trashedFolder, 6000)

        await olderArrives()

        expect(await row('older')).toMatchObject({ path: 'trash:Docs/a.txt', trashedAt: 6000 })
        expect(
          await db().getFirstAsync('SELECT trashedFolder FROM files WHERE id = ?', 'older'),
        ).toEqual({ trashedFolder })
      },
    )

    it("leaves the file's delete as it is where the other device's delete was of a folder the file was moved to", async () => {
      await trashedElsewhere('Other', 6000)

      await olderArrives()

      expect(await row('older')).toMatchObject({ path: 'trash:Docs/a.txt', trashedAt: 5000 })
    })

    it("leaves the file's delete as it is where another device then trashed by itself another file of the folder entry both went into", async () => {
      await file('b', 'Docs/b.txt', 1000)
      await apply([{ id: 'b', to: null, at: 5000 }])
      await trashedElsewhere('Docs', 6000)
      await trashedElsewhere('Docs', 6000, 'b')
      await trashedElsewhere(null, 7000, 'b')

      await olderArrives()

      expect(await row('older')).toMatchObject({ path: 'trash:Docs/a.txt', trashedAt: 6000 })
    })
  })
})

describe("a shell's save made while it was not running", () => {
  const stamp = (name: string, at: number, baseId?: string) =>
    stampShellSave(db(), { name, directoryId: null }, { at, baseId })

  it('is stamped above two older versions of another device that followed a later move to its name in separate syncs', async () => {
    await file('a', 'a.txt', 1000)
    await apply([{ id: 'a', to: 'b.txt', at: 5000 }])
    for (const [id, saved] of [
      ['first', 2000],
      ['second', 3000],
    ] as const) {
      await file(id, 'a.txt', saved)
      await applyPathChangesToArrivals(db(), [id], 6000)
    }

    const saved = await stamp('b.txt', 4000, 'a')

    expect((await row('first')).updatedAt).toBe(5001)
    expect((await row('second')).updatedAt).toBe(5002)
    expect(saved).toBe(5003)
  })

  it('moves a version another device saved after the move up where the save reaches its stamp', async () => {
    await file('a', 'a.txt', 1000)
    await apply([{ id: 'a', to: 'b.txt', at: 5000 }])
    await file('after', 'b.txt', 5002)

    const saved = await stamp('b.txt', 4000, 'a')

    expect(saved).toBe(5002)
    expect((await row('after')).updatedAt).toBe(5003)
  })

  it('takes its own time where no move to its name is recorded, above the version it was edited from and a version saved at the same time', async () => {
    await file('a', 'a.txt', 1000)
    await file('same', 'a.txt', 4000)
    await file('after', 'a.txt', 9000)

    expect(await stamp('c.txt', 4000)).toBe(4000)
    expect(await stamp('a.txt', 4000, 'a')).toBe(4001)
    expect((await row('after')).updatedAt).toBe(9000)
  })
})

describe('imports still running into a folder a batch changes', () => {
  /** An import still being fed into the folder at `path`, with one file of it waiting to be copied. */
  async function importInto(id: string, path: string) {
    const directoryId = (await getOrCreateDirectoryAtPath(db(), path)).id
    await insertImport(db(), {
      id,
      source: 'picker',
      directoryId,
      pendingTags: null,
      expectedCount: 0,
      dedupByHash: 0,
      dirSourceRef: null,
      sealed: 0,
      startedAt: 1,
      updatedAt: 1,
      lastActivityAt: 1,
    })
    await db().runAsync(
      `INSERT INTO import_files (id, importId, state, name, type, size, createdAt, updatedAt, addedAt, directoryId, sourceKind)
       VALUES (?, ?, 'pending', 'new.jpg', 'image/jpeg', 1, 1, 1, 1, ?, 'media')`,
      `${id}-file`,
      id,
      directoryId,
    )
  }
  const imports = () =>
    db().getAllAsync(
      `SELECT f.id, f.state, d.path, di.path AS importPath
       FROM import_files f JOIN imports i ON i.id = f.importId
       LEFT JOIN directories d ON d.id = f.directoryId
       LEFT JOIN directories di ON di.id = i.directoryId ORDER BY f.id`,
    )

  it('go on into the folder theirs was merged into, a folder inside it included', async () => {
    await file('x', 'X/x.txt', 1000)
    await file('y', 'Y/X/y.txt', 1000)
    await importInto('top', 'X')
    await importInto('inner', 'X/Sub')

    const done = await apply([], [{ from: 'X', to: 'Y/X', at: 5000 }])

    expect(done.failedImports).toEqual([])
    expect(await imports()).toEqual([
      { id: 'inner-file', state: 'pending', path: 'Y/X/Sub', importPath: 'Y/X/Sub' },
      { id: 'top-file', state: 'pending', path: 'Y/X', importPath: 'Y/X' },
    ])
    expect((await row('x')).path).toBe('Y/X/x.txt')
    expect(await db().getAllAsync(`SELECT path FROM directories ORDER BY path`)).toEqual([
      { path: 'Y' },
      { path: 'Y/X' },
      { path: 'Y/X/Sub' },
    ])
  })

  it('fail where the batch deletes their folder', async () => {
    await file('x', 'X/x.txt', 1000)
    await importInto('top', 'X')

    const done = await apply([], [{ from: 'X', to: null, at: 5000 }])

    expect(done.failedImports).toEqual([{ id: 'top-file', type: 'image/jpeg' }])
    expect(await imports()).toMatchObject([{ id: 'top-file', state: 'failed', path: null }])
  })

  it('fail for a folder deleted inside a folder that was merged into another', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('b', 'B/b.txt', 1000)
    await importInto('top', 'A')
    await importInto('inner', 'A/C')

    const done = await apply(
      [],
      [
        { from: 'A', to: 'B', at: 5000 },
        { from: 'A/C', to: null, at: 5000 },
      ],
    )

    expect(done.failedImports).toEqual([{ id: 'inner-file', type: 'image/jpeg' }])
    expect(await imports()).toMatchObject([
      { id: 'inner-file', state: 'failed', path: null },
      { id: 'top-file', state: 'pending', path: 'B' },
    ])
    expect(await db().getAllAsync(`SELECT path FROM directories ORDER BY path`)).toEqual([
      { path: 'B' },
    ])
  })

  it('fail for a folder deleted with another renamed to its name, which keeps its own id and imports', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('b', 'B/b.txt', 1000)
    await importInto('deleted', 'A')
    await importInto('renamed', 'B')
    const renamed = (await queryDirectoryByPath(db(), 'B'))?.id

    const done = await apply(
      [],
      [
        { from: 'A', to: null, at: 5000 },
        { from: 'B', to: 'A', at: 5000 },
      ],
    )

    expect(done.failedImports).toEqual([{ id: 'deleted-file', type: 'image/jpeg' }])
    expect(await imports()).toMatchObject([
      { id: 'deleted-file', state: 'failed', path: null },
      { id: 'renamed-file', state: 'pending', path: 'A', importPath: 'A' },
    ])
    expect(await db().getAllAsync(`SELECT id, path FROM directories`)).toEqual([
      { id: renamed, path: 'A' },
    ])
    expect((await row('a')).path).toBe('trash:A/a.txt')
    expect((await row('b')).path).toBe('A/b.txt')
  })

  it('fail for a folder deleted with a file moved into a new folder of its name', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('f', 'f.txt', 1000)
    await importInto('deleted', 'A')
    const deleted = (await queryDirectoryByPath(db(), 'A'))?.id

    const done = await apply(
      [{ id: 'f', to: 'A/f.txt', at: 5000 }],
      [{ from: 'A', to: null, at: 5000 }],
    )

    expect(done.failedImports).toEqual([{ id: 'deleted-file', type: 'image/jpeg' }])
    expect((await row('a')).path).toBe('trash:A/a.txt')
    expect((await row('f')).path).toBe('A/f.txt')
    const folders = await db().getAllAsync<{ id: string; path: string }>(
      `SELECT id, path FROM directories`,
    )
    expect(folders).toMatchObject([{ path: 'A' }])
    expect(folders[0].id).not.toBe(deleted)
  })

  it('fail for a folder deleted with the folder above it, where another folder moved to its path', async () => {
    await file('a', 'A/C/a.txt', 1000)
    await file('b', 'B/b.txt', 1000)
    await importInto('deleted', 'A/C')
    await importInto('moved', 'B')
    const moved = (await queryDirectoryByPath(db(), 'B'))?.id

    const done = await apply(
      [],
      [
        { from: 'A', to: null, at: 5000 },
        { from: 'B', to: 'A/C', at: 5000 },
      ],
    )

    expect(done.failedImports).toEqual([{ id: 'deleted-file', type: 'image/jpeg' }])
    expect(await imports()).toMatchObject([
      { id: 'deleted-file', state: 'failed', path: null },
      { id: 'moved-file', state: 'pending', path: 'A/C' },
    ])
    expect((await queryDirectoryByPath(db(), 'A/C'))?.id).toBe(moved)
    expect((await row('a')).path).toBe('trash:A/C/a.txt')
    expect((await row('b')).path).toBe('A/C/b.txt')
  })

  it.each([
    ['by itself', []],
    ['with the folder above it renamed', [{ from: 'A', to: 'B', at: 5000 }]],
  ])(
    'fail for a folder deleted %s where a version later than the delete stays at its path, in a folder made anew',
    async (_, beside) => {
      await file('late', 'A/C/late.txt', 9000)
      await importInto('deleted', 'A/C')
      const deleted = (await queryDirectoryByPath(db(), 'A/C'))?.id

      const done = await apply([], [{ from: 'A/C', to: null, at: 5000 }, ...beside])

      expect(done.failedImports).toEqual([{ id: 'deleted-file', type: 'image/jpeg' }])
      expect((await row('late')).path).toBe('A/C/late.txt')
      const kept = await queryDirectoryByPath(db(), 'A/C')
      expect(kept).not.toBeNull()
      expect(kept?.id).not.toBe(deleted)
    },
  )

  it('fail for a folder deleted in a folder that was renamed, where a file and another folder were moved to its new path', async () => {
    await file('c', 'A/C/c.txt', 1000)
    await file('d', 'D/d.txt', 1000)
    await file('f', 'f.txt', 1000)
    await importInto('deleted', 'A/C')
    await importInto('moved', 'D')
    const moved = (await queryDirectoryByPath(db(), 'D'))?.id

    const done = await apply(
      [{ id: 'f', to: 'B/C/f.txt', at: 5000 }],
      [
        { from: 'A/C', to: null, at: 5000 },
        { from: 'A', to: 'B', at: 5000 },
        { from: 'D', to: 'B/C', at: 5000 },
      ],
    )

    expect(done.failedImports).toEqual([{ id: 'deleted-file', type: 'image/jpeg' }])
    expect(await imports()).toMatchObject([
      { id: 'deleted-file', state: 'failed', path: null },
      { id: 'moved-file', state: 'pending', path: 'B/C' },
    ])
    expect((await queryDirectoryByPath(db(), 'B/C'))?.id).toBe(moved)
    expect((await row('c')).path).toBe('trash:A/C/c.txt')
    expect((await row('d')).path).toBe('B/C/d.txt')
    expect((await row('f')).path).toBe('B/C/f.txt')
  })
})

describe('a batch deleting a folder with more files than SQLite binds in one statement', () => {
  // SQLITE_MAX_VARIABLE_NUMBER is 32766 in the SQLite the tests run on, and one id is bound per file.
  const FILES = 33_000

  it('trashes every file in it as one entry', async () => {
    const dir = await getOrCreateDirectoryAtPath(db(), 'Big')
    await db().runAsync(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO files (id, name, size, type, kind, createdAt, updatedAt, addedAt, hash, directoryId, stackId)
       SELECT 'f' || i, 'f' || i || '.txt', 1, 'text/plain', 'file', 1000, 1000, 1000, 'sha256:h' || i, ?, 'f' || i
       FROM n`,
      FILES,
      dir.id,
    )

    await apply([], [{ from: 'Big', to: null, at: 5000 }])

    const trashed = await db().getFirstAsync<{ n: number }>(
      `SELECT count(*) AS n FROM files WHERE trashedAt = 5000 AND trashedFolder = 'Big'`,
    )
    expect(trashed?.n).toBe(FILES)
  }, 30_000)
})

describe('the same batch sent again', () => {
  const tables = async () => ({
    files: await everything(),
    directories: await db().getAllAsync('SELECT * FROM directories ORDER BY id'),
    pathChanges: await db().getAllAsync('SELECT * FROM path_changes ORDER BY rowid'),
  })

  /** Applies the batch, then again, and expects the second to change no file, folder or record. */
  async function sentTwice(files: ProviderBatch['files'], folders: ProviderBatch['folders'] = []) {
    await apply(files, folders, 50_000)
    const once = await tables()
    await apply(files, folders, 60_000)
    expect(await tables()).toEqual(once)
  }

  it('changes nothing for a folder moved, with a file moved and another deleted beside it', async () => {
    await file('a', 'a.txt', 1000)
    await file('a2', 'a.txt', 2000)
    await file('b', 'Docs/b.txt', 1000)
    await file('c', 'c.txt', 1000)

    await sentTwice(
      [
        { id: 'a', to: 'x.txt', at: 5000 },
        { id: 'c', to: null, at: 5000 },
      ],
      [{ from: 'Docs', to: 'Work', at: 5000 }],
    )

    expect((await row('b')).path).toBe('Work/b.txt')
  })

  it('changes nothing for a file moved into a folder named with spaces around it', async () => {
    await file('a', 'a.txt', 1000)

    await sentTwice([{ id: 'a', to: ' B /a.txt', at: 5000 }])

    expect((await row('a')).path).toBe('B/a.txt')
  })

  it('changes nothing for two folders swapped', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('b', 'B/b.txt', 1000)
    const swap = [
      { from: 'A', to: 'B', at: 5000 },
      { from: 'B', to: 'A', at: 5000 },
    ]

    await sentTwice([], swap)

    expect((await row('a')).path).toBe('B/a.txt')
    expect((await row('b')).path).toBe('A/b.txt')
  })

  it('changes nothing for two folders swapped with an entry for each file in them', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('b', 'B/b.txt', 1000)

    await sentTwice(
      [
        { id: 'a', to: 'B/a.txt', at: 5000 },
        { id: 'b', to: 'A/b.txt', at: 5000 },
      ],
      [
        { from: 'A', to: 'B', at: 5000 },
        { from: 'B', to: 'A', at: 5000 },
      ],
    )

    expect((await row('a')).path).toBe('B/a.txt')
    expect((await row('b')).path).toBe('A/b.txt')
  })

  it('changes nothing for a folder renamed to the name of another renamed before it', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('b', 'B/b.txt', 1000)

    await sentTwice(
      [],
      [
        { from: 'A', to: 'B', at: 6000 },
        { from: 'B', to: 'C', at: 5000 },
      ],
    )

    expect((await row('a')).path).toBe('B/a.txt')
    expect((await row('b')).path).toBe('C/b.txt')
  })

  it('changes nothing for a folder renamed to the name of another renamed before it, with an entry for each file in them', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('b', 'B/b.txt', 1000)

    await sentTwice(
      [
        { id: 'a', to: 'B/a.txt', at: 6000 },
        { id: 'b', to: 'C/b.txt', at: 5000 },
      ],
      [
        { from: 'A', to: 'B', at: 6000 },
        { from: 'B', to: 'C', at: 5000 },
      ],
    )

    expect((await row('a')).path).toBe('B/a.txt')
    expect((await row('b')).path).toBe('C/b.txt')
  })

  it('changes nothing for a folder deleted with another renamed to its name', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('late', 'A/late.txt', 9000)
    await file('b', 'B/b.txt', 1000)

    await sentTwice(
      [],
      [
        { from: 'A', to: null, at: 5000 },
        { from: 'B', to: 'A', at: 5000 },
      ],
    )

    expect((await row('a')).path).toBe('trash:A/a.txt')
    expect((await row('late')).path).toBe('A/late.txt')
    expect((await row('b')).path).toBe('A/b.txt')
  })

  it('changes nothing for a folder deleted with a file moved into a new folder of its name', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('f', 'f.txt', 1000)

    await sentTwice([{ id: 'f', to: 'A/f.txt', at: 5000 }], [{ from: 'A', to: null, at: 5000 }])

    expect((await row('a')).path).toBe('trash:A/a.txt')
    expect((await row('f')).path).toBe('A/f.txt')
  })

  it('changes nothing for a folder merged into another with a folder in it deleted', async () => {
    await file('a', 'A/a.txt', 1000)
    await file('c', 'A/C/c.txt', 1000)
    await file('b', 'B/b.txt', 1000)

    await sentTwice(
      [],
      [
        { from: 'A', to: 'B', at: 5000 },
        { from: 'A/C', to: null, at: 5000 },
      ],
    )

    expect((await row('a')).path).toBe('B/a.txt')
    expect((await row('c')).path).toBe('trash:A/C/c.txt')
  })

  it('changes nothing for a folder deleted with its files', async () => {
    await file('a', 'Docs/a.txt', 1000)
    await file('a2', 'Docs/a.txt', 4999)
    await file('peer', 'Docs/sub/p.txt', 1000)
    await file('late', 'Docs/l.txt', 9000)

    await sentTwice([{ id: 'a', to: null, at: 5000 }], [{ from: 'Docs', to: null, at: 5000 }])

    expect((await row('a2')).trashedFolder).toBe('Docs')
    expect((await row('late')).path).toBe('Docs/l.txt')
  })

  it('changes nothing for a file moved, and for one moved onto the name of another', async () => {
    await file('a', 'a.txt', 1000)
    await file('a2', 'a.txt', 2000)
    await file('b', 'b.txt', 1000)
    await file('c', 'c.txt', 3000)

    await sentTwice([
      { id: 'a', to: 'Docs/x.txt', at: 5000 },
      { id: 'b', to: 'c.txt', at: 5000 },
    ])

    expect((await row('a2')).path).toBe('Docs/x.txt')
    expect((await row('b')).path).toBe('c.txt')
  })

  it('changes nothing for a file deleted', async () => {
    await file('a', 'a.txt', 1000)
    await file('a2', 'a.txt', 4999)

    await sentTwice([{ id: 'a', to: null, at: 5000 }])

    expect((await row('a2')).path).toBe('trash:a.txt')
  })

  it.each([
    ['the daily pass trashed', { trashedAt: 2000 + OLDER_VERSION_TRASH_AGE, aboveOwn: true }],
    ['a delete of that version trashed', { trashedAt: 3000 }],
    ['a delete of that version trashed from another folder', { trashedAt: 3000 }, 'Old'],
  ])(
    "changes nothing for a file moved onto a newer file's name that has an older version %s",
    async (_, trash, from = '') => {
      await file('a', 'a.txt', 1000)
      await file('a2', 'a.txt', 2000)
      await trashFilesAndThumbnails(db(), ['a'], trash)
      await db().runAsync(`UPDATE files SET trashedFrom = ? WHERE id = 'a'`, from)
      const at = 2000 + OLDER_VERSION_TRASH_AGE + 5000
      await file('b', 'b.txt', at + 1000)

      await sentTwice([{ id: 'a', to: 'b.txt', at }])

      expect(await row('a2')).toMatchObject({ path: 'b.txt', current: 0 })
      expect((await row('a')).path).toBe(from ? `trash:${from}/a.txt` : 'trash:a.txt')
    },
  )

  it('changes nothing for a file taken out of the trash', async () => {
    await file('a', 'Docs/a.txt', 1000)
    await deleteDirectoryAndTrashFiles(db(), (await queryDirectoryByPath(db(), 'Docs'))!.id)
    const at = (await row('a')).trashedAt! + 10_000

    await sentTwice([{ id: 'a', to: 'Work/a.txt', at }])

    expect((await row('a')).path).toBe('Work/a.txt')
  })

  it('changes nothing for a file kept at its path where the folder it was in moved', async () => {
    await file('a', 'Docs/a.txt', 1000)
    await file('b', 'Docs/b.txt', 1000)

    await sentTwice(
      [
        { id: 'a', to: 'Docs/a.txt', at: 7000 },
        { id: 'b', to: 'Work/b.txt', at: 6000 },
      ],
      [{ from: 'Docs', to: 'Work', at: 6000 }],
    )

    expect((await row('a')).path).toBe('Docs/a.txt')
    expect((await row('b')).path).toBe('Work/b.txt')
  })

  it("records nothing where a folder's delete is sent again after the folder was restored, so another device's older file that arrives after stays in the folder", async () => {
    await file('a', 'Docs/a.txt', 1000)
    const deleted = [{ from: 'Docs', to: null, at: 5000 }]
    await apply([], deleted, 50_000)
    await restoreFilesAndThumbnails(db(), ['a'])

    await apply([], deleted, 60_000)
    await file('late', 'Docs/late.txt', 4000)
    await applyPathChangesToArrivals(db(), ['late'], 70_000)

    expect(await db().getAllAsync('SELECT path, batch, restoredBatch FROM path_changes')).toEqual([
      { path: 'Docs', batch: 1, restoredBatch: 1 },
    ])
    expect((await row('a')).path).toBe('Docs/a.txt')
    expect((await row('late')).path).toBe('Docs/late.txt')
  })
})
