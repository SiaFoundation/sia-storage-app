/*
 * Seeded random sessions for `applyProviderBatch`.
 *
 * Each seed builds a small library, then makes what a person does in a
 * file manager while the shell is not running, on a tree held in memory:
 * folders moved, renamed, moved onto a folder of the same name, and deleted,
 * one inside another, and files moved and deleted. The batch is the
 * difference between the tree before and after, as a shell sends it: an
 * entry for each folder and file that is not where the entries of the
 * folders above it put it.
 *
 * The library is then checked against the tree: every file the person kept
 * is live where they left it, every file they deleted is in the trash entry
 * the batch's rule gives it, a file another device saved later is where it
 * was, an import into a folder they deleted has failed and any other is
 * still running into the folder where they left it, the same batch sent
 * again changes nothing, and restoring each trash entry puts its files back
 * at the paths they had before the batch.
 *
 * PROVIDER_BATCH_SEEDS=<from>:<count> runs another range, for a long run.
 */
import { getOrCreateDirectoryAtPath } from './directories'
import { insertFile } from './files'
import { insertImport } from './imports'
import type { ProviderBatch } from '../../types/provider'
import { applyProviderBatch } from './providerBatch'
import { db, setupTestDb, teardownTestDb } from './test-setup'
import { restoreFilesAndThumbnails } from './trash'

type Folder = {
  name: string
  parent: Folder | null
  /** Its path before the session, or null for one made during it. */
  before: string | null
  state: 'here' | 'deleted' | 'merged'
  /** The folder it was moved onto. */
  into?: Folder
  /** When it was last moved or deleted. */
  at?: number
  /** Whether a delete named it, rather than a folder above it. */
  named?: boolean
  importId?: string
}

type File = {
  id: string
  parent: Folder | null
  before: string
  deleted: boolean
  at?: number
  /** Whether a delete named it, rather than a folder it was in. */
  named?: boolean
}

const FOLDER_NAMES = ['A', 'B', 'C', 'D']
const STAMP = 1000
/** Later than every entry of a session. */
const LATE = 9_000_000

/** mulberry32. */
function random(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    below: (n: number) => Math.floor(next() * n),
    pick: <T>(items: T[]) => items[Math.floor(next() * items.length)],
    chance: (p: number) => next() < p,
  }
}

const pathOf = (folder: Folder | null): string =>
  folder === null
    ? ''
    : folder.parent === null
      ? folder.name
      : `${pathOf(folder.parent)}/${folder.name}`
const join = (folder: string, name: string) => (folder === '' ? name : `${folder}/${name}`)
const under = (path: string, folder: string) => path.startsWith(`${folder}/`)
const dirOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0))

function session(seed: number) {
  const r = random(seed)
  const folders: Folder[] = []
  const files: File[] = []
  const late: { id: string; path: string }[] = []
  const childOf = (parent: Folder | null, name: string) =>
    folders.find((f) => f.state === 'here' && f.parent === parent && f.name === name)
  const here = () => folders.filter((f) => f.state === 'here')
  const inside = (folder: Folder, of: Folder): boolean =>
    folder === of || (folder.parent !== null && inside(folder.parent, of))

  for (let i = 0, n = 3 + r.below(5); i < n; i++) {
    const parent = r.chance(0.4) || folders.length === 0 ? null : r.pick(folders)
    const name = r.pick(FOLDER_NAMES)
    if (childOf(parent, name)) continue
    const folder: Folder = { name, parent, before: null, state: 'here' }
    folder.before = pathOf(folder)
    if (r.chance(0.5)) folder.importId = `import${folders.length}`
    folders.push(folder)
  }
  for (let i = 0, n = 4 + r.below(7); i < n; i++) {
    const parent = r.chance(0.2) ? null : r.pick(folders)
    files.push({ id: `f${i}`, parent, before: join(pathOf(parent), `f${i}.txt`), deleted: false })
  }
  for (let i = 0, n = r.below(3); i < n; i++) {
    late.push({ id: `late${i}`, path: join(pathOf(r.pick(folders)), `late${i}.txt`) })
  }
  const before = folders.slice()

  /** A folder to put something in: the top, one that is there, or a new one at the top. */
  const destination = (not?: Folder): Folder | null => {
    const roll = r.below(10)
    if (roll < 2) return null
    const open = here().filter((f) => !not || !inside(f, not))
    if (roll < 8 && open.length > 0) return r.pick(open)
    const name = r.pick([...FOLDER_NAMES, 'N'])
    const there = childOf(null, name)
    if (there) return not && inside(there, not) ? null : there
    const made: Folder = { name, parent: null, before: null, state: 'here' }
    folders.push(made)
    return made
  }
  const remove = (folder: Folder, at: number) => {
    folder.state = 'deleted'
    folder.at = at
    for (const child of here().filter((f) => f.parent === folder)) remove(child, at)
    for (const file of files.filter((f) => !f.deleted && f.parent === folder)) {
      file.deleted = true
      file.at = at
    }
  }
  const merge = (folder: Folder, onto: Folder, at: number) => {
    for (const child of here().filter((f) => f.parent === folder)) {
      const same = childOf(onto, child.name)
      if (same) merge(child, same, at)
      else child.parent = onto
    }
    for (const file of files.filter((f) => !f.deleted && f.parent === folder)) file.parent = onto
    folder.state = 'merged'
    folder.into = onto
    folder.at = at
  }

  let at = 5000
  // Now and then two changes carry one time, as a folder and a file deleted together do.
  for (let i = 0, n = 1 + r.below(6); i < n; i++, at += r.chance(0.3) ? 0 : 1000) {
    const roll = r.below(10)
    const kept = files.filter((f) => !f.deleted)
    if (roll < 4 && here().length > 0) {
      const folder = r.pick(here())
      const parent = destination(folder)
      const name = r.chance(0.5) ? folder.name : r.pick(FOLDER_NAMES)
      const onto = childOf(parent, name)
      if (onto === folder) continue
      if (onto) merge(folder, onto, at)
      else Object.assign(folder, { parent, name, at })
    } else if (roll < 6 && here().length > 0) {
      const folder = r.pick(here())
      remove(folder, at)
      folder.named = true
    } else if (roll < 8 && kept.length > 0) {
      Object.assign(r.pick(kept), { parent: destination(), at })
    } else if (kept.length > 0) {
      Object.assign(r.pick(kept), { deleted: true, at, named: true })
    }
  }

  /** Where a folder is now, or null for one that is gone. */
  const now = (folder: Folder): string | null =>
    folder.state === 'here' ? pathOf(folder) : folder.state === 'merged' ? now(folder.into!) : null
  const entries: ProviderBatch['folders'] = []
  /** Where the entries of the folders above `path` put it. */
  const expected = (path: string): string | null => {
    let above: ProviderBatch['folders'][number] | undefined
    for (const e of entries) {
      if (under(path, e.from) && (!above || e.from.length > above.from.length)) above = e
    }
    return above ? (above.to === null ? null : above.to + path.slice(above.from.length)) : path
  }
  const byDepth = (a: Folder, b: Folder) =>
    a.before!.split('/').length - b.before!.split('/').length
  for (const folder of before.slice().sort(byDepth)) {
    const to = now(folder)
    if (to !== expected(folder.before!) || folder.named) {
      entries.push({ from: folder.before!, to, at: folder.at ?? at })
    }
  }
  const everyFile = r.chance(0.3)
  const fileEntries: ProviderBatch['files'] = []
  for (const file of files) {
    const to = file.deleted ? null : join(pathOf(file.parent), `${file.id}.txt`)
    const above = entries
      .filter((e) => under(file.before, e.from))
      .sort((a, b) => b.from.length - a.from.length)[0]
    if (to !== expected(file.before) || file.named) {
      fileEntries.push({ id: file.id, to, at: file.at ?? at })
    } else if (everyFile && above) {
      fileEntries.push({ id: file.id, to, at: above.at })
    }
  }

  /** The trash entry of a deleted file: the deepest folder entry above it where that is a delete at the file's time. */
  const trashEntry = (file: File) => {
    const own = fileEntries.find((e) => e.id === file.id)
    const above = entries
      .filter((e) => under(file.before, e.from))
      .sort((a, b) => b.from.length - a.from.length)[0]
    const time = own?.at ?? above!.at
    const folder = above && above.to === null && above.at === time ? above.from : null
    return { trashedAt: time, trashedFolder: folder }
  }

  return {
    before,
    files,
    late,
    batch: { files: fileEntries, folders: entries },
    now,
    trashEntry,
  }
}

async function insert(id: string, path: string, updatedAt: number) {
  const folder = dirOf(path)
  const directoryId = folder === '' ? null : (await getOrCreateDirectoryAtPath(db(), folder)).id
  await insertFile(
    db(),
    {
      id,
      name: path.slice(path.lastIndexOf('/') + 1),
      type: 'text/plain',
      kind: 'file',
      size: 1,
      hash: `sha256:${id}`,
      createdAt: STAMP,
      updatedAt,
      mediaAssetId: null,
      addedAt: STAMP,
      trashedAt: null,
      deletedAt: null,
    },
    { directoryId },
  )
}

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

type Row = {
  id: string
  path: string
  trashedAt: number | null
  trashedFolder: string | null
  deletedAt: number | null
}
const rows = () =>
  db().getAllAsync<Row>(
    `SELECT f.id, coalesce(d.path || '/', '') || f.name AS path, f.trashedAt, f.trashedFolder, f.deletedAt
     FROM files f LEFT JOIN directories d ON d.id = f.directoryId WHERE f.kind = 'file' ORDER BY f.id`,
  )
const tables = async () => ({
  files: await db().getAllAsync('SELECT * FROM files ORDER BY id'),
  directories: await db().getAllAsync('SELECT * FROM directories ORDER BY id'),
  pathChanges: await db().getAllAsync('SELECT * FROM path_changes ORDER BY rowid'),
  imports: await db().getAllAsync('SELECT * FROM import_files ORDER BY id'),
})

/** Runs one seed and answers what the library has that the session does not expect, with the batch. */
async function run(seed: number): Promise<string[]> {
  const s = session(seed)
  for (const folder of s.before) await getOrCreateDirectoryAtPath(db(), folder.before!)
  for (const file of s.files) await insert(file.id, file.before, STAMP)
  for (const file of s.late) await insert(file.id, file.path, LATE)
  for (const folder of s.before) {
    if (folder.importId) await importInto(folder.importId, folder.before!)
  }
  const wrong: string[] = []
  const expect = (what: string, got: unknown, want: unknown) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      wrong.push(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
    }
  }

  await applyProviderBatch(db(), s.batch, 50_000)
  const once = await tables()
  const after = new Map((await rows()).map((row) => [row.id, row]))
  for (const file of s.files) {
    const row = after.get(file.id)!
    if (file.deleted) {
      const { trashedAt, trashedFolder } = row
      expect(`${file.id} trash entry`, { trashedAt, trashedFolder }, s.trashEntry(file))
    } else {
      const { path, trashedAt } = row
      expect(
        file.id,
        { path, trashedAt },
        {
          path: join(pathOf(file.parent), `${file.id}.txt`),
          trashedAt: null,
        },
      )
    }
    expect(`${file.id} deleted for good`, row.deletedAt, null)
  }
  for (const file of s.late) {
    const { path, trashedAt } = after.get(file.id)!
    expect(file.id, { path, trashedAt }, { path: file.path, trashedAt: null })
  }
  const imports = await db().getAllAsync<{ id: string; state: string; path: string | null }>(
    `SELECT i.id, i.state, d.path FROM import_files i LEFT JOIN directories d ON d.id = i.directoryId`,
  )
  for (const folder of s.before) {
    if (!folder.importId) continue
    const to = s.now(folder)
    const { state, path } = imports.find((i) => i.id === `${folder.importId}-file`)!
    expect(
      `import into ${folder.before}`,
      { state, path },
      to === null ? { state: 'failed', path: null } : { state: 'pending', path: to },
    )
  }
  expect(
    'folders left aside',
    await db().getAllAsync(`SELECT path FROM directories WHERE path < 'A'`),
    [],
  )

  await applyProviderBatch(db(), s.batch, 60_000)
  expect('sent again', await tables(), once)

  const entries = new Map<string, string[]>()
  for (const file of s.files.filter((f) => f.deleted)) {
    const { trashedAt, trashedFolder } = after.get(file.id)!
    const key = `${trashedAt}\0${trashedFolder}`
    entries.set(key, [...(entries.get(key) ?? []), file.id])
  }
  for (const ids of entries.values()) await restoreFilesAndThumbnails(db(), ids)
  const restored = new Map((await rows()).map((row) => [row.id, row]))
  for (const file of s.files.filter((f) => f.deleted)) {
    const { path, trashedAt } = restored.get(file.id)!
    expect(`${file.id} restored`, { path, trashedAt }, { path: file.before, trashedAt: null })
  }
  return wrong.length > 0 ? [...wrong, `batch: ${JSON.stringify(s.batch)}`] : []
}

describe('random offline sessions applied as one batch', () => {
  const [from, count] = (process.env.PROVIDER_BATCH_SEEDS ?? '1:300').split(':').map(Number)

  it(`leave the library as the person left the folder, for seeds ${from} to ${from + count - 1}`, async () => {
    const failed: Record<number, string[]> = {}
    for (let seed = from; seed < from + count; seed++) {
      await setupTestDb()
      try {
        const wrong = await run(seed)
        if (wrong.length > 0) failed[seed] = wrong
      } catch (error) {
        failed[seed] = [String(error)]
      } finally {
        await teardownTestDb()
      }
      if (Object.keys(failed).length >= 5) break
    }
    expect(failed).toEqual({})
  }, 600_000)
})
