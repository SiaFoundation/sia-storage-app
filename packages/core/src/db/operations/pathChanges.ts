/*
 * Folder moves and deletes made on this device, and what each one does to
 * another device's file that arrives after it.
 *
 * Folders do not sync. A folder's delete or move reaches other devices only
 * through the files this device had in it, each stamped with the time of the
 * change, and sync keeps whichever copy of a file has the later stamp. A file
 * another device put in the folder before the change, and that syncs down
 * only after it, arrives at the folder's old path with a stamp older than the
 * change, where nothing would ever take it away again.
 *
 * So each change is recorded with its time, and sync-down hands every live
 * file it writes to `applyPathChangesToArrivals`, which gives it each
 * change made after its stamp: it follows a move, or goes to the trash, with
 * the folder as one trash entry for a folder's delete. It is stamped above its
 * own stamp and flagged for sync-up, so last-write-wins carries the change to
 * every device, and under the versions of its name there that were saved
 * after it (`stampsInSavedOrder`), so a version saved before the current one
 * does not replace it. The changes of one batch describe one end state,
 * not steps, so they are applied together (`pathChangeFor`), and batches oldest
 * first. A file is looked up by the folders above it, so an arrival costs by
 * the depth of its path, however many changes are recorded.
 *
 * A change reaches the versions of a file together or not at all. Versions
 * share a name and a folder and nothing else, so where another device saved
 * one at the arriving version's path after the change, it can be the same
 * file, saved again by a device that had not seen the change, and every
 * version stays there. Taking only the older ones would leave one file's
 * versions in two folders, with an older one current in the new folder. A
 * version made on this device at that path after the change is a new file,
 * made after the folder had gone, and holds nothing back. Only the versions
 * on this device count. One that arrives in a later sync than the versions
 * a change already took stays where it was saved.
 *
 * A record is dropped once older than the trash keeps a file. A folder
 * delete's record stays when the folder is restored and takes the time of
 * the restore (`restoredAt`) and the number of the last batch recorded
 * before it (`restoredBatch`). The files the restore brings back were in the
 * trash for every change made or recorded before it, so none of those
 * reached them, and a file arriving later that the delete reaches is in the
 * folder with them and takes only the changes after both. The time counts
 * as well as the number because a change can be recorded after the restore
 * with an earlier time, which the restored files, stamped by the restore,
 * do not follow. It keeps its own stamp, so it sits under the versions of
 * its name the restore stamped, whenever each was saved. A restored delete
 * is kept past that age while a change its restore comes after can still
 * apply.
 *
 * A restore names a trash entry by the `trashedFolder` and `trashedAt` of
 * its files, which a delete gives them as its path and time. Another device
 * that deletes the folder later, or a folder above it, before it has this
 * device's delete, puts its own on those files, and sync keeps the later.
 * The record takes that entry (`entryFolder`, `entryAt`) as sync-down writes
 * it, so a restore of the files still counts for the delete made here, and a
 * file the delete reaches afterwards goes to the trash with them. A restore
 * of a file the other device did not have, left in the entry made here,
 * counts as well. Where other devices' deletes leave its files in several
 * entries, the record takes the one trashed last, and a restore of another
 * of them does not count.
 */
import type { DatabaseAdapter } from '../../adapters/db'
import { TRASH_AUTO_PURGE_AGE } from '../../config'
import { naturalSortKey } from '../../lib/naturalSortKey'
import { ensureDirectoriesAtPaths } from './directories'
import { flagObjectsForFiles } from './localObjects'
import { isRestoredNameOf, trashFilesAndThumbnails } from './trash'
import { restampTo, savedStamp } from './versionStamps'

/** The folder at `path` was moved to `toPath`, or deleted where that is null, at `at`. */
export type PathChange = { path: string; toPath: string | null; at: number }

/** Records `changes`, made together, as one batch. */
export async function recordPathChanges(tx: DatabaseAdapter, changes: PathChange[]): Promise<void> {
  if (changes.length === 0) return
  await tx.runAsync(
    `INSERT INTO path_changes (path, toPath, at, batch)
     SELECT json_extract(j.value, '$.path'), json_extract(j.value, '$.toPath'),
       json_extract(j.value, '$.at'), (SELECT coalesce(max(batch), 0) + 1 FROM path_changes)
     FROM json_each(?) j`,
    JSON.stringify(changes),
  )
  // After the insert, so the highest batch number is never dropped and given
  // out again, which would put a new batch at or under a `restoredBatch`.
  const oldest = Math.min(...changes.map((c) => c.at)) - TRASH_AUTO_PURGE_AGE
  await tx.runAsync(
    `DELETE FROM path_changes WHERE at < ? AND NOT (
       restoredBatch IS NOT NULL AND EXISTS (
         SELECT 1 FROM path_changes b
         WHERE b.batch > path_changes.batch AND b.at >= ?
           AND (b.batch <= path_changes.restoredBatch OR b.at < path_changes.restoredAt)))`,
    oldest,
    oldest,
  )
}

/**
 * The columns that name the trash entry a folder's delete made, and the one
 * another device's delete moved its files to, each with the index a lookup
 * by them uses. A statement matches one pair at a time and names the index,
 * since without table statistics, which a device may not have, the planner
 * reads every recorded delete for each entry it is given.
 */
const ENTRY_COLUMNS = [
  ['path', 'at', 'idx_path_changes_path'],
  ['entryFolder', 'entryAt', 'idx_path_changes_entryAt'],
] as const

/**
 * Records that each folder delete with files in the trash entry of the
 * folder `path` trashed at `at`, the entry it made or the one another
 * device's delete moved its files to, was restored at
 * `restoredAt`. A restore made here comes after every batch recorded so far,
 * whatever time each carries. One another device made (`elsewhere`) reaches
 * this device later, so it comes after the changes made up to its time
 * only. A delete restored again takes the later restore, as for a trash
 * entry restored one file at a time.
 */
export async function recordFolderRestores(
  tx: DatabaseAdapter,
  restores: { path: string; at: number; restoredAt: number; elsewhere?: boolean }[],
): Promise<void> {
  if (restores.length === 0) return
  // One row for each delete, at the latest of its restores.
  const byDelete = new Map<
    string,
    { path: string; at: number; restoredAt: number; elsewhere: boolean }
  >()
  for (const r of restores) {
    const key = JSON.stringify([r.path, r.at])
    const known = byDelete.get(key)
    byDelete.set(key, {
      path: r.path,
      at: r.at,
      restoredAt: Math.max(r.restoredAt, known?.restoredAt ?? r.restoredAt),
      elsewhere: (r.elsewhere ?? false) && (known?.elsewhere ?? true),
    })
  }
  // The entry a delete made and the one its files were moved to are matched
  // by a statement each. Where both are restored together, one statement
  // would give the delete the time of either.
  const entries = JSON.stringify([...byDelete.values()])
  for (const [folder, trashedAt, index] of ENTRY_COLUMNS) {
    await tx.runAsync(
      `UPDATE path_changes INDEXED BY ${index} SET
         restoredBatch = max(
           batch,
           coalesce(restoredBatch, 0),
           CASE WHEN json_extract(j.value, '$.elsewhere') THEN 0
             ELSE (SELECT max(b.batch) FROM path_changes b) END),
         restoredAt = max(coalesce(restoredAt, 0), json_extract(j.value, '$.restoredAt'))
       FROM json_each(?) j
       WHERE path_changes.toPath IS NULL
         AND path_changes.${folder} = json_extract(j.value, '$.path')
         AND path_changes.${trashedAt} = json_extract(j.value, '$.at')`,
      entries,
    )
  }
}

/**
 * Records, for each folder delete here whose trashed files `arriving` holds
 * a version of, the trash entry that version puts the file in, for sync-down
 * to run before it writes those versions over the trashed rows. Each is
 * another device's trashed version of a file, later than the row here, with
 * the `trashedFolder` and `trashedAt` it carries.
 *
 * A delete takes only an entry of its own folder or of a folder above it,
 * which holds everything the delete took. A file another device trashed by
 * itself, or with a folder inside the deleted one or one it was moved to,
 * has left the delete's entry and the rest of the folder has not, so it
 * leaves the delete as it is. Where the versions put its files in several
 * such entries, the delete takes the one trashed last.
 */
export async function recordFolderDeletesRetrashed(
  tx: DatabaseAdapter,
  arriving: { id: string; trashedFolder: string; trashedAt: number }[],
): Promise<void> {
  if (arriving.length === 0) return
  // The entries those versions take a file out of, each with the one it goes to.
  const moved = await tx.getAllAsync<{
    path: string
    at: number
    folder: string
    trashedAt: number
  }>(
    `SELECT DISTINCT f.trashedFolder AS path, f.trashedAt AS at,
       json_extract(j.value, '$.trashedFolder') AS folder,
       json_extract(j.value, '$.trashedAt') AS trashedAt
     FROM json_each(?) j CROSS JOIN files f ON f.id = json_extract(j.value, '$.id')
     WHERE f.trashedAt IS NOT NULL AND f.trashedFolder IS NOT NULL AND f.deletedAt IS NULL
       AND NOT (f.trashedFolder = json_extract(j.value, '$.trashedFolder')
         AND f.trashedAt = json_extract(j.value, '$.trashedAt'))`,
    JSON.stringify(arriving),
  )
  if (moved.length === 0) return
  // The deletes with files in those entries, by the entry each made and by
  // the one its files were moved to, a read each for its index.
  const deletes = await tx.getAllAsync<{
    id: number
    path: string
    at: number
    entryFolder: string | null
    entryAt: number | null
  }>(
    `SELECT rowid AS id, path, at, entryFolder, entryAt
     FROM path_changes INDEXED BY idx_path_changes_path
     WHERE toPath IS NULL AND path IN (SELECT value FROM json_each(?))
     UNION
     SELECT rowid AS id, path, at, entryFolder, entryAt
     FROM path_changes INDEXED BY idx_path_changes_entryAt
     WHERE toPath IS NULL AND entryAt IN (SELECT value FROM json_each(?))`,
    JSON.stringify([...new Set(moved.map((m) => m.path))]),
    JSON.stringify([...new Set(moved.map((m) => m.at))]),
  )
  const entries: { id: number; folder: string; trashedAt: number }[] = []
  for (const d of deletes) {
    const to = moved
      .filter((m) => {
        const fromMoved = m.path === d.entryFolder && m.at === d.entryAt
        if (!fromMoved && !(m.path === d.path && m.at === d.at)) return false
        if (m.folder !== d.path && !d.path.startsWith(`${m.folder}/`)) return false
        // A file left in the entry the delete made, going to an entry trashed
        // before the one the delete has, leaves it with the later one.
        return fromMoved || d.entryAt === null || m.trashedAt > d.entryAt
      })
      .reduce<(typeof moved)[number] | undefined>(
        (last, m) => (last && last.trashedAt >= m.trashedAt ? last : m),
        undefined,
      )
    if (to) entries.push({ id: d.id, folder: to.folder, trashedAt: to.trashedAt })
  }
  if (entries.length === 0) return
  await tx.runAsync(
    `UPDATE path_changes SET entryFolder = json_extract(j.value, '$.folder'),
       entryAt = json_extract(j.value, '$.trashedAt')
     FROM json_each(?) j WHERE path_changes.rowid = json_extract(j.value, '$.id')`,
    JSON.stringify(entries),
  )
}

/**
 * Records as restored each folder's delete that took one of `arriving` into
 * the trash, where the arriving version is where a restore puts the file, for
 * sync-down to run before it writes those versions over the trashed rows.
 * Each is another device's live version of a file, later than the row here,
 * with the name and folder path it arrives at and its stamp. The restore
 * gave it that stamp unless its device has edited it since. Either way a
 * change made here before that stamp does not reach the version, so the
 * stamp is the time the restore counts from.
 *
 * A restore puts a file back in the folder it was trashed from, under its
 * name, or under a ` (restored)` name where another file has taken that name
 * since. Nothing a version carries says a restore made it, so one anywhere
 * else, or under any other name, counts as a rename or a move another device
 * made without the delete, and leaves the delete as it is. Counting the
 * folder restored for a file moved out of it would leave an older file that
 * arrives in the folder afterwards live, where the same file arriving before
 * the delete is in the trash. A file restored and then renamed or moved
 * before its device synced leaves the delete as it is as well, and an older
 * file that arrives in the folder after it goes to the trash.
 */
export async function recordFolderRestoresOfTrashed(
  tx: DatabaseAdapter,
  arriving: { id: string; name: string; directory: string; updatedAt: number }[],
): Promise<void> {
  if (arriving.length === 0) return
  const trashed = await tx.getAllAsync<{
    id: string
    name: string
    fromPath: string
    path: string
    at: number
  }>(
    `SELECT f.id, f.name, coalesce(f.trashedFrom, '') AS fromPath,
       f.trashedFolder AS path, f.trashedAt AS at
     FROM json_each(?) j CROSS JOIN files f ON f.id = j.value
     WHERE f.trashedAt IS NOT NULL AND f.trashedFolder IS NOT NULL`,
    JSON.stringify([...new Set(arriving.map((a) => a.id))]),
  )
  const deletes = trashed.flatMap((row) =>
    arriving
      .filter(
        (a) =>
          a.id === row.id && a.directory === row.fromPath && isRestoredNameOf(a.name, row.name),
      )
      .map((a) => ({ path: row.path, at: row.at, restoredAt: a.updatedAt, elsewhere: true })),
  )
  await recordFolderRestores(tx, deletes)
}

const dirOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0))

/** Each folder above `path`, the paths a change reaching a file at `path` can name. */
const above = (path: string) => {
  const paths: string[] = []
  for (let dir = dirOf(path); dir !== ''; dir = dirOf(dir)) paths.push(dir)
  return paths
}

/**
 * The change of a batch that reaches a file at `path`, that of the deepest
 * folder holding it. A deeper folder's change is where that folder ended up,
 * which already counts the folders above it.
 */
function pathChangeFor<C extends PathChange>(path: string, changes: C[]): C | undefined {
  let found: C | undefined
  for (const change of changes) {
    if (!path.startsWith(`${change.path}/`)) continue
    if (!found || change.path.length > found.path.length) found = change
  }
  return found
}

/** Where `change` puts a file at `path`, null for a delete. */
function pathAfter(path: string, change: PathChange): string | null {
  return change.toPath === null ? null : change.toPath + path.slice(change.path.length)
}

/**
 * A recorded change. A delete that was restored has the time of its folder's
 * restore and the last batch recorded before it, and one whose files another
 * device's delete took has the trash entry they are in.
 */
type Recorded = PathChange & {
  restoredBatch: number | null
  restoredAt: number | null
  entryFolder: string | null
  entryAt: number | null
}

type Stamped = { id: string; updatedAt: number }
/** A version with `saved`, the stamp it had before `restampTo` stamped it (`savedStamp`). */
type Saved = Stamped & { saved: number }

const oldestFirst = (a: Stamped, b: Stamped) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : 1)

/**
 * The stamps that put `arriving` versions among the versions `there`, of a
 * version stack or of one file in a trash entry, by when each was saved. An
 * arriving version was saved at its own stamp. `at` is when the change that
 * brings them there was made.
 *
 * The change stamped the versions it found with its own time, so by stamp
 * alone an arriving version would sit above or below all of them whatever
 * their real order, and a version another device saved before the one that
 * was current here would replace it as current on every device.
 *
 * The versions there keep the order their stamps give them. An arriving
 * version goes under the lowest of them that was not saved before it, and on
 * top where every one was. It takes the stamp just under the version above
 * it and no later than `at`, and always one above its own stamp so its move
 * wins the sync race against the copy that arrived. A version there moves
 * only where an arriving one is under it and the version below it reached
 * its stamp, and only upwards. Answers the stamp of every arriving version
 * and of each version there that has to move.
 */
export function stampsInSavedOrder(
  there: Saved[],
  arriving: Stamped[],
  at: number,
): Map<string, number> {
  const late = [...arriving].sort(oldestFirst)
  const rows: (Stamped & { arriving: boolean })[] = []
  let next = 0
  for (const r of [...there].sort(oldestFirst)) {
    for (; next < late.length && late[next].updatedAt <= r.saved; next++) {
      rows.push({ ...late[next], arriving: true })
    }
    rows.push({ ...r, arriving: false })
  }
  for (; next < late.length; next++) rows.push({ ...late[next], arriving: true })
  // Newest first, each arriving version aims just under the version above it.
  const aims = new Map<string, number>()
  let under = at + 1
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    if (r.arriving) aims.set(r.id, --under)
    else under = Math.min(under, r.updatedAt)
  }
  // Oldest first, each version from the first arriving one up clears the one
  // below it. Two versions there that share a stamp under it stay as they are.
  const stamps = new Map<string, number>()
  let below = -Infinity
  let placed = false
  for (const r of rows) {
    let stamp = r.updatedAt
    if (r.arriving) {
      placed = true
      stamp = Math.max(r.updatedAt + 1, below + 1, aims.get(r.id) as number)
    } else if (placed) {
      stamp = Math.max(r.updatedAt, below + 1)
    }
    if (stamp !== r.updatedAt) stamps.set(r.id, stamp)
    below = stamp
  }
  return stamps
}

const STAMP = `json_extract(j.value, '$.u')`
const stampsJson = (stamps: Map<string, number>) =>
  JSON.stringify([...stamps].map(([id, u]) => ({ id, u })))

/**
 * Gives every version of a file the name and folder `to`, stamped by
 * `stampsInSavedOrder` among the versions of another file already there.
 * Flags the versions there that it had to move, and the caller flags the
 * ones it placed.
 */
async function relocateVersions(
  tx: DatabaseAdapter,
  versions: Stamped[],
  to: { name: string; directoryId: string | null },
  at: number,
): Promise<void> {
  const ids = versions.map((v) => v.id)
  const there = await tx.getAllAsync<Saved>(
    `SELECT f.id, f.updatedAt, ${savedStamp('f')} AS saved FROM files f
     WHERE f.name = ? AND f.directoryId IS ? AND f.kind = 'file' AND f.trashedAt IS NULL
       AND f.deletedAt IS NULL AND f.id NOT IN (SELECT value FROM json_each(?))`,
    to.name,
    to.directoryId,
    JSON.stringify(ids),
  )
  const stamps = stampsInSavedOrder(there, versions, at)
  await tx.runAsync(
    `UPDATE files SET name = ?, nameSortKey = ?, directoryId = ?, ${restampTo(STAMP)}
     FROM json_each(?) j
     WHERE files.id = json_extract(j.value, '$.id')
       AND files.id IN (SELECT value FROM json_each(?))`,
    to.name,
    naturalSortKey(to.name),
    to.directoryId,
    stampsJson(stamps),
    JSON.stringify(ids),
  )
  await restampOthers(tx, stamps, ids)
}

/** Gives each version in `stamps` that is not one of `placed` its stamp, and flags it for sync-up. */
async function restampOthers(
  tx: DatabaseAdapter,
  stamps: Map<string, number>,
  placed: string[],
): Promise<void> {
  const arriving = new Set(placed)
  const moved = new Map([...stamps].filter(([id]) => !arriving.has(id)))
  if (moved.size === 0) return
  await tx.runAsync(
    `UPDATE files SET ${restampTo(STAMP)}
     FROM json_each(?) j WHERE files.id = json_extract(j.value, '$.id')`,
    stampsJson(moved),
  )
  await flagObjectsForFiles(tx, [...moved.keys()])
}

/**
 * Trashes the files a delete took into the trash entry of the folder
 * `folder` trashed at `at`, as `deleteDirectoryAndTrashFiles` trashes a
 * folder's files. Each file keeps
 * `from`, the path of the folder it was in when the delete was made, as
 * where a restore puts it back. Each is stamped by `stampsInSavedOrder`
 * among the versions of its name the entry already holds from that folder,
 * which is the order a restore brings them back in.
 */
async function trashWithFolder(
  tx: DatabaseAdapter,
  files: { ids: string[]; from: string }[],
  at: number,
  folder: string,
): Promise<void> {
  const ids = files.flatMap((file) => file.ids)
  const from = JSON.stringify(
    files.flatMap((file) => file.ids.map((id) => ({ id, from: file.from }))),
  )
  // Read before the trash below stamps them.
  const arriving = await tx.getAllAsync<Stamped & { name: string; from: string }>(
    `SELECT f.id, f.updatedAt, f.name, json_extract(j.value, '$.from') AS "from"
     FROM json_each(?) j CROSS JOIN files f ON f.id = json_extract(j.value, '$.id')
     WHERE f.kind = 'file'`,
    from,
  )
  await trashFilesAndThumbnails(tx, ids, {
    trashedAt: at,
    folder,
    keepFolders: true,
    skipCurrentRecalc: true,
  })
  await tx.runAsync(
    `UPDATE files SET trashedFrom = json_extract(j.value, '$.from')
     FROM json_each(?) j WHERE files.id = json_extract(j.value, '$.id')`,
    from,
  )
  const groups = new Map<string, { name: string; from: string; arriving: Stamped[] }>()
  for (const a of arriving) {
    const key = JSON.stringify([a.name, a.from])
    const group = groups.get(key) ?? { name: a.name, from: a.from, arriving: [] }
    group.arriving.push({ id: a.id, updatedAt: a.updatedAt })
    groups.set(key, group)
  }
  const keys = [...groups.keys()]
  const there = await tx.getAllAsync<Saved & { k: number }>(
    `SELECT g.key AS k, o.id, o.updatedAt, ${savedStamp('o')} AS saved
     FROM json_each(?) g CROSS JOIN files o
       ON o.name = json_extract(g.value, '$[0]')
         AND coalesce(o.trashedFrom, '') = json_extract(g.value, '$[1]') AND o.trashedAt = ?
     WHERE o.kind = 'file' AND o.deletedAt IS NULL
       AND o.id NOT IN (SELECT value FROM json_each(?))`,
    `[${keys.join(',')}]`,
    at,
    JSON.stringify(ids),
  )
  const stamps = new Map<string, number>()
  keys.forEach((key, k) => {
    const group = groups.get(key)!
    const entry = there.filter((r) => r.k === k)
    for (const [id, u] of stampsInSavedOrder(entry, group.arriving, at)) stamps.set(id, u)
  })
  const placed = new Map([...stamps].filter(([id]) => ids.includes(id)))
  // The trash above stamped them from its own base and kept their stamps
  // from before, which `restampTo` leaves as they are.
  await tx.runAsync(
    `UPDATE files SET ${restampTo(STAMP)}
     FROM json_each(?) j WHERE files.id = json_extract(j.value, '$.id')`,
    stampsJson(placed),
  )
  await restampOthers(tx, stamps, ids)
}

/**
 * Applies to the live versions in `fileIds` the recorded changes that reach
 * each of them, and answers the version stacks it left and joined,
 * for the caller to recalculate, and the folders it left, for the caller to
 * delete where they are empty. The caller runs it in its transaction.
 */
export async function applyPathChangesToArrivals(
  tx: DatabaseAdapter,
  fileIds: string[],
  now = Date.now(),
): Promise<{ groups: { name: string; directoryId: string | null }[]; directoryIds: string[] }> {
  const groups: { name: string; directoryId: string | null }[] = []
  const directoryIds: string[] = []
  if (fileIds.length === 0) return { groups, directoryIds }
  const since = now - TRASH_AUTO_PURGE_AGE
  // Sync-down calls this for every batch on every platform, and most
  // libraries record nothing.
  const any = await tx.getFirstAsync('SELECT 1 FROM path_changes WHERE at >= ? LIMIT 1', since)
  if (!any) return { groups, directoryIds }
  const arrived = await tx.getAllAsync<{
    id: string
    updatedAt: number
    name: string
    directoryId: string | null
    dir: string
    /** The latest stamp at which it or another device's live version at its path was saved. */
    newest: number
  }>(
    // Sync-down also hands over this device's own versions as they come back
    // from the indexer, since an equal stamp counts as the remote copy
    // winning. One a change here stamped still has that stamp, and the change
    // has already put it where it belongs, so it is not placed again.
    `SELECT f.id, f.updatedAt, f.name, f.directoryId, coalesce(d.path, '') AS dir,
       (SELECT max(${savedStamp('o')}) FROM files o
        WHERE o.name = f.name AND o.directoryId IS f.directoryId AND o.kind = 'file'
          AND o.trashedAt IS NULL AND o.deletedAt IS NULL
          AND (o.id = f.id OR o.addedElsewhereAt IS NOT NULL)) AS newest
     FROM json_each(?) j CROSS JOIN files f ON f.id = j.value
     LEFT JOIN directories d ON d.id = f.directoryId
     WHERE f.kind = 'file' AND f.trashedAt IS NULL AND f.deletedAt IS NULL
       AND f.restampedTo IS NOT f.updatedAt
     ORDER BY f.updatedAt DESC, f.id DESC`,
    JSON.stringify(fileIds),
  )
  type Arrival = {
    row: (typeof arrived)[number]
    path: string
    /** The time of the last change that reached it. */
    at?: number
    deleted?: Recorded
    /** The last batch read for it, from which its next lookup goes on. */
    from: number
    /** The latest restore of a folder it arrived in, which no change made before reaches it past. */
    restoredAt?: number
  }
  // Each round reads, for every file still moving, the changes at the
  // folders above it, all files in one statement. A file a change moved is
  // looked up again from its new path, for the batches after that change, so
  // the rounds follow the longest chain of moves, not the files.
  let moving: Arrival[] = arrived.map((row) => ({
    row,
    path: row.dir === '' ? row.name : `${row.dir}/${row.name}`,
    from: -1,
  }))
  const done: Arrival[] = []
  while (moving.length > 0) {
    const records = await tx.getAllAsync<Recorded & { batch: number }>(
      `SELECT path, toPath, at, restoredBatch, restoredAt, entryFolder, entryAt, batch
       FROM path_changes
       WHERE path IN (SELECT value FROM json_each(?)) AND batch > ?
         AND (at >= ? OR restoredBatch IS NOT NULL)
       ORDER BY batch, rowid`,
      JSON.stringify([...new Set(moving.flatMap((a) => above(a.path)))]),
      Math.min(...moving.map((a) => a.from)),
      since,
    )
    const batches = new Map<number, Recorded[]>()
    for (const r of records) {
      const known = batches.get(r.batch)
      if (known) known.push(r)
      else batches.set(r.batch, [r])
    }
    const next: Arrival[] = []
    for (const a of moving) {
      let moved = false
      for (const [batch, changes] of batches) {
        if (batch <= a.from) continue
        a.from = batch
        // `pathChangeFor` takes only a change of a folder above the file.
        const change = pathChangeFor(a.path, changes)
        // Where it arrived, the latest save among it and the other devices'
        // versions there decides for all of them. A change that moved it gave
        // it that change's time.
        const since = Math.max(a.at ?? a.row.newest, a.restoredAt ?? 0)
        if (!change || change.at < since) continue
        if (change.toPath === null && change.restoredBatch !== null) {
          // The restore put it back at this path, after every batch up to
          // that one and every change made before the restore's time.
          a.from = change.restoredBatch
          a.restoredAt = Math.max(a.restoredAt ?? 0, change.restoredAt ?? 0)
          continue
        }
        a.at = change.at
        const to = pathAfter(a.path, change)
        if (to === null) {
          a.deleted = change
          break
        }
        if (to === a.path) continue
        a.path = to
        moved = true
        break
      }
      ;(moved ? next : done).push(a)
    }
    moving = next
  }
  const placed = new Map<string, { versions: { id: string; updatedAt: number }[]; at: number }>()
  const trashed = new Map<
    string,
    { at: number; folder: string; files: { ids: string[]; from: string }[] }
  >()
  for (const { row, path, at, deleted } of done) {
    if (at === undefined) continue
    groups.push({ name: row.name, directoryId: row.directoryId })
    if (row.directoryId !== null) directoryIds.push(row.directoryId)
    if (deleted) {
      // Into the entry the delete's files are in, so that one restore brings
      // it back with them.
      const folder = deleted.entryFolder ?? deleted.path
      const trashedAt = deleted.entryAt ?? at
      const key = `${trashedAt}\0${folder}`
      const entry = trashed.get(key) ?? { at: trashedAt, folder, files: [] }
      entry.files.push({ ids: [row.id], from: dirOf(path) })
      trashed.set(key, entry)
      continue
    }
    const key = `${path}\0${at}`
    const known = placed.get(key) ?? { versions: [], at }
    known.versions.push({ id: row.id, updatedAt: row.updatedAt })
    placed.set(key, known)
  }
  for (const { at, folder, files } of trashed.values()) await trashWithFolder(tx, files, at, folder)
  const pathOf = (key: string) => key.slice(0, key.indexOf('\0'))
  const dirIds = await ensureDirectoriesAtPaths(
    tx,
    [...placed.keys()].map((key) => dirOf(pathOf(key))).filter((dir) => dir !== ''),
  )
  for (const [key, { versions, at }] of placed) {
    const path = pathOf(key)
    const dir = dirOf(path)
    const name = path.slice(dir === '' ? 0 : dir.length + 1)
    const directoryId = dir === '' ? null : dirIds.get(dir)!
    await relocateVersions(tx, versions, { name, directoryId }, at)
    groups.push({ name, directoryId })
    if (directoryId !== null) directoryIds.push(directoryId)
  }
  await flagObjectsForFiles(
    tx,
    [...placed.values()].flatMap(({ versions }) => versions.map((v) => v.id)),
  )
  return { groups, directoryIds }
}
