/**
 * Another device, offline while folders are renamed, moved, deleted and
 * restored here, saves two versions of one file in a folder as it still sees
 * it. The older is from before every change here and the newer from some point
 * among them. Both reach this device after the last change, and
 * `applyPathChangesToArrivals` places them from the changes recorded.
 *
 * They belong where they would be had both been in that folder from the
 * moment the newer was saved. The changes made before that moment leave them
 * alone, and the ones after it move, trash and restore them with the folder.
 * Each round makes one random run of changes here, lets the two versions
 * arrive after it, and compares every file's place and version order with a
 * second database that had them from that moment.
 */
import {
  deleteDirectoryAndTrashFiles,
  getOrCreateDirectoryAtPath,
  moveDirectory,
  queryDirectoryByPath,
  renameDirectory,
} from './directories'
import { insertFile, recalculateCurrentForGroups } from './files'
import { applyPathChangesToArrivals } from './pathChanges'
import { db, setupTestDb, teardownTestDb } from './test-setup'
import { restoreFilesAndThumbnails } from './trash'

type Op =
  | { kind: 'rename'; path: string; name: string }
  | { kind: 'move'; path: string; parent: string | null }
  | { kind: 'delete'; path: string }
  /** Restores every file of the trash entry the `entry`th delete made. */
  | { kind: 'restore'; entry: number }
  | { kind: 'make'; id: string; path: string; name: string }

const START = 1_700_000_000_000
const FOLDERS = ['A', 'A/B', 'A/B/C', 'D']
const THEIRS = ['theirs-old', 'theirs-new']
/** Deletes and restores come up three times as often as the rest. */
const KINDS = [
  'rename',
  'move',
  'make',
  'delete',
  'delete',
  'delete',
  'restore',
  'restore',
  'restore',
] as const

let clock = START
let nowSpy: jest.SpyInstance

beforeEach(() => {
  nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => clock)
})
afterEach(async () => {
  nowSpy.mockRestore()
  await teardownTestDb()
})

async function insert(id: string, name: string, folder: string, updatedAt: number, here: boolean) {
  const directoryId = (await getOrCreateDirectoryAtPath(db(), folder)).id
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
      addedAt: clock,
      trashedAt: null,
      deletedAt: null,
    },
    { directoryId },
  )
  if (!here)
    await db().runAsync('UPDATE files SET addedElsewhereAt = ? WHERE id = ?', updatedAt, id)
}

/** The newer version is saved half a second after the `saved`th change here, or before the first. */
const theirsArrive = async (folder: string, saved: number) => {
  await insert('theirs-old', 'theirs.txt', folder, START - 9000, false)
  await insert('theirs-new', 'theirs.txt', folder, START + 1000 * saved + 500, false)
}

const folders = async () =>
  (await db().getAllAsync<{ path: string }>('SELECT path FROM directories ORDER BY path')).map(
    (d) => d.path,
  )

/** The folder live file `id` is in and every folder above it. */
async function foldersDownTo(id: string): Promise<string[]> {
  const row = await db().getFirstAsync<{ path: string }>(
    `SELECT d.path FROM files f JOIN directories d ON d.id = f.directoryId
     WHERE f.id = ? AND f.trashedAt IS NULL`,
    id,
  )
  const parts = row ? row.path.split('/') : []
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'))
}

/** Makes `op` as the `n`th change, a second after the one before, and answers whether it could be made. */
async function make(
  op: Op,
  n: number,
  deletes: { folder: string; at: number }[],
): Promise<boolean> {
  clock = START + 1000 * (n + 1)
  if (op.kind === 'make') {
    await insert(op.id, op.name, op.path, clock, true)
    return true
  }
  if (op.kind === 'restore') {
    const entry = deletes[op.entry]
    const ids = await db().getAllAsync<{ id: string }>(
      'SELECT id FROM files WHERE trashedFolder = ? AND trashedAt = ?',
      entry.folder,
      entry.at,
    )
    if (ids.length === 0) return false
    await restoreFilesAndThumbnails(
      db(),
      ids.map((r) => r.id),
    )
    return true
  }
  const dir = await queryDirectoryByPath(db(), op.path)
  if (!dir) return false
  if (op.kind === 'delete') {
    await deleteDirectoryAndTrashFiles(db(), dir.id)
    deletes.push({ folder: op.path, at: clock })
    return true
  }
  try {
    if (op.kind === 'rename') await renameDirectory(db(), dir.id, op.name)
    else await moveDirectory(db(), dir.id, op.parent)
    return true
  } catch {
    return false
  }
}

/**
 * Where every file is, and for each the versions of its name there, newest
 * first. Without `ordered`, only the other device's two versions are listed
 * in that order, after the rest.
 */
async function state(ordered: boolean): Promise<string[]> {
  const rows = await db().getAllAsync<{
    id: string
    name: string
    folder: string | null
    trashedAt: number | null
    trashedFolder: string | null
    trashedFrom: string | null
  }>(
    `SELECT f.id, f.name, d.path AS folder, f.trashedAt, f.trashedFolder, f.trashedFrom
     FROM files f LEFT JOIN directories d ON d.id = f.directoryId
     WHERE f.kind = 'file' ORDER BY f.updatedAt DESC, f.id DESC`,
  )
  const places = new Map<string, string[]>()
  for (const r of rows) {
    const place = JSON.stringify([r.name, r.folder, r.trashedAt, r.trashedFolder, r.trashedFrom])
    places.set(place, [...(places.get(place) ?? []), r.id])
  }
  return [...places]
    .map(([place, ids]) => {
      const theirs = ids.filter((id) => THEIRS.includes(id))
      const rest = ids.filter((id) => !THEIRS.includes(id)).sort()
      return ordered
        ? `${place} ${ids.join(' > ')}`
        : `${place} ${rest.join(' ')} | ${theirs.join(' > ')}`
    })
    .sort()
}

async function start(): Promise<void> {
  await setupTestDb()
  clock = START - 10_000
  for (const [i, folder] of FOLDERS.entries())
    await insert(`ours${i}`, `ours${i}.txt`, folder, clock, true)
  clock = START
}

it('leaves two versions that arrive after a random run of folder changes where they would be had they been there since the newer was saved', async () => {
  // mulberry32. The low bits of a linear congruential generator repeat every
  // few draws, and `% 4` of them picks the same folder in every round.
  let seed = 11
  const random = (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % below
  }
  for (let round = 0; round < 600; round++) {
    const homeIndex = random(FOLDERS.length)
    const home = FOLDERS[homeIndex]

    // This device's own run, which the two versions reach after its last change.
    await start()
    const ops: Op[] = []
    const deletes: { folder: string; at: number }[] = []
    const count = 2 + random(6)
    const savedBefore = random(count + 1)
    let saved: number | undefined
    for (let i = 0; i < count; i++) {
      if (i === savedBefore) saved = ops.length
      const paths = await folders()
      // Two times in three the change is to the folder the two versions were
      // saved in or to one above it, wherever the changes so far have left it.
      // The file this device had in that folder from the start shows where.
      const lineage = random(3) ? await foldersDownTo(`ours${homeIndex}`) : []
      const from = lineage.length > 0 ? lineage : paths
      const path = from[random(from.length)]
      const kind = KINDS[random(KINDS.length)]
      let op: Op | undefined
      if (kind === 'restore') {
        if (deletes.length > 0) op = { kind, entry: random(deletes.length) }
      } else if (kind === 'make') {
        // In a folder there now or one that was there at the start, under a
        // new name or the other device's file's name.
        const folder = random(2) ? FOLDERS[random(FOLDERS.length)] : path
        if (folder) {
          op = {
            kind,
            id: `made${i}`,
            path: folder,
            name: random(2) ? 'theirs.txt' : `made${i}.txt`,
          }
        }
      } else if (path !== undefined) {
        if (kind === 'rename') op = { kind, path, name: `N${round}x${i}` }
        else if (kind === 'delete') op = { kind, path }
        else op = { kind, path, parent: random(3) ? paths[random(paths.length)] : null }
      }
      if (op && (await make(op, ops.length, deletes))) ops.push(op)
    }
    saved ??= ops.length
    // A restore stamps the versions it brings back with its own time and does
    // not keep when each was saved. A version that arrives after it keeps its
    // own stamp, under them, where one restored with them kept its place
    // among them. So a run with a restore is compared on where each file is
    // and not on version order.
    const ordered = ops.every((op) => op.kind !== 'restore')
    clock = START + 1000 * (ops.length + 1)
    await theirsArrive(home, saved)
    const changed = await applyPathChangesToArrivals(db(), THEIRS)
    await recalculateCurrentForGroups(db(), changed.groups)
    const late = await state(ordered)
    await teardownTestDb()

    // The same run with both versions in the folder from when the newer was saved.
    await start()
    const again: { folder: string; at: number }[] = []
    for (const [n, op] of ops.entries()) {
      if (n === saved) await theirsArrive(home, saved)
      if (!(await make(op, n, again))) throw new Error(`round ${round}: ${JSON.stringify(op)}`)
    }
    if (saved === ops.length) await theirsArrive(home, saved)
    const early = await state(ordered)
    const renamed = await db().getFirstAsync(
      `SELECT 1 FROM files WHERE kind = 'file' AND name NOT GLOB 'ours[0-9].txt'
         AND name NOT GLOB 'made[0-9].txt' AND name != 'theirs.txt'`,
    )
    await teardownTestDb()
    // A restore renames a file whose name is taken where it goes back, which
    // depends on whether the two versions are here yet.
    if (renamed) continue

    if (JSON.stringify(late) !== JSON.stringify(early)) {
      throw new Error(
        `round ${round}, home ${home}, newer saved after change ${saved}\n` +
          `${ops.map((op) => JSON.stringify(op)).join('\n')}\n` +
          `early:\n  ${early.join('\n  ')}\nlate:\n  ${late.join('\n  ')}`,
      )
    }
  }
}, 120_000)
