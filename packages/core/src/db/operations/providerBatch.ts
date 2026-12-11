/*
 * Applies what a storage-provider shell found changed in its folder while it
 * was not running.
 *
 * The shell compares where each item was when it and the library last
 * agreed with where it is now, and sends the end state rather than the steps:
 * where each file it had ended up, by the file's id, or that it was deleted,
 * and where each folder it moved or deleted went, by the folder's old path,
 * each with the time the shell gives it. A folder a file is put in is made
 * where the library has none. Folder names are taken as the library stores
 * them (`storable`).
 *
 * Every version is decided once, against the library as it was before the
 * batch, by one change, so no order between entries matters, and a swap or a
 * chain of renames needs no place in between. A file entry decides the
 * versions of its file, which are every live version, wherever another
 * device put it, or for a file in the trash the versions trashed with its
 * newest one (`trashEntryOf`), apart from those stamped later than it.
 * Every other live version at a file entry's old path or under a folder
 * entry's old path, ones the shell never had included, is decided by the
 * change `pathChangeFor` picks for an arrival there, the file's or else the deepest folder's above it. A version
 * stamped later than the change that would decide it keeps its place, as
 * sync-down would have kept it had the change been made and synced on time.
 *
 * Where a version ends up, the time it is stamped with, the trash entry it
 * goes in and the record written for it all follow from its one change. A
 * file's delete goes in a folder's trash entry where the folder's entry
 * stands for the file's (`folderCovering`), which is where the deepest
 * folder entry above the file is a delete made at the same time. The file's
 * delete is then not recorded either, so a restore of the folder finds one
 * record for all of it. Any other deleted file is trashed and recorded by
 * itself.
 *
 * Each change the batch makes is recorded (`pathChanges.ts`), so another
 * device's older version that arrives later follows it, as one that reached
 * the library before the batch does. Two versions another device saved on either side of
 * an entry are the exception. Arriving after the batch they stay together
 * where they were saved, and here before it only the later one stays.
 *
 * The same batch applied twice changes nothing, as for a shell that stopped
 * before it heard back. A folder entry already recorded is not applied
 * again, since its old path can name another folder by then, as after a
 * swap. A file entry finds its versions where it put them, and records
 * nothing it recorded before (`alreadyMade`, `sentBefore`).
 *
 * Three things the batch does not do, each of which leaves a file somewhere
 * a user did not expect and loses none. A delete under a folder the same
 * batch moved is trashed from its path before the batch, so a restore puts
 * it back there, in a folder made anew, and not in the moved folder. A
 * folder entry reaches live versions only, so files another device trashed
 * before the folder was moved stay in the trash. A folder moved onto an
 * existing folder joins it file by file, so its own folder rows go and a
 * folder in it that held no file and no running import is not made there.
 */
import type { DatabaseAdapter } from '../../adapters/db'
import type { ProviderBatch, ProviderBatchOutcome } from '../../types/provider'
import * as sql from '../sql'
import {
  getOrCreateDirectoryAtPath,
  moveDirectoryTree,
  queryDirectoryById,
  queryDirectoryByPath,
  sanitizeDirectorySegment,
} from './directories'
import { recalculateCurrentForGroups, writeRelocation } from './files'
import {
  pathAfter,
  type PathChange,
  pathChangeFor,
  dirOf,
  recordFolderRestores,
  recordPathChanges,
  trashWithFolder,
} from './pathChanges'
import { failImportFilesInDirectory, moveImportsToDirectory } from './imports'
import { trashedAsOlderVersion } from './trash'

export type ProviderBatchApplied = {
  files: ProviderBatchOutcome[]
  /**
   * For each file entry, one version of the file as it was before the batch,
   * a live one where it had one, by which the caller finds the file after a
   * move onto another file's name merged the two. Null where the library has
   * no version under the file's id, as for a file this batch sent before put
   * on another file's name.
   */
  rowIds: (string | null)[]
  trashed: string[]
  /** Imports into a deleted folder that were still running, now failed, whose bytes the caller removes. */
  failedImports: { id: string; type: string }[]
}

type Version = {
  id: string
  updatedAt: number
  hash: string
  name: string
  directoryId: string | null
  /** Its path before the batch, where it was trashed from for one in the trash. */
  path: string
  trashed: number
  /** For one in the trash, its trash entry's folder and time, which name the folder delete a restore records as restored. */
  trashedFolder?: string | null
  trashedAt?: number | null
}

/** A change of the batch. A file's carries the index of the file entry it is of. */
type Change = PathChange & { entry?: number }

/**
 * The one change of the batch that decides a version, or none for a version
 * that keeps its place. Where it ends up, its stamp, its trash entry and the
 * record written for it all follow from that change.
 */
type Placement = { version: Version; change?: Change }

const LIVE = `f.kind = 'file' AND f.trashedAt IS NULL AND f.deletedAt IS NULL`
const COLUMNS = `f.id, f.updatedAt, f.hash, f.name, f.directoryId, f.trashedAt IS NOT NULL AS trashed`
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const under = (path: string, folder: string) => path.startsWith(`${folder}/`)

export async function applyProviderBatch(
  db: DatabaseAdapter,
  sent: ProviderBatch,
  now = Date.now(),
): Promise<ProviderBatchApplied> {
  const batch = storable(sent)
  return sql.transaction(db, async (tx) => {
    const placements = new Map<string, Placement>()
    let records: Change[] = []
    const files: ProviderBatchOutcome[] = []
    const rowIds: (string | null)[] = []
    const made = await recordedAt(tx, [...batch.files, ...batch.folders])
    const folderChanges = batch.folders.map((f) => ({
      path: f.from,
      toPath: f.to,
      at: f.at,
      file: false,
    }))
    const madeFolders = folderChanges.filter((c) => made.some((r) => same(r, c)))
    const inTrash = await trashedVersionsOf(
      tx,
      batch.files.map((f) => f.id),
    )

    for (const [i, entry] of batch.files.entries()) {
      const live = await liveVersionsOf(tx, entry.id)
      const versions =
        live.length > 0
          ? live
          : sentBefore(entry, made)
            ? []
            : trashEntryOf(inTrash.get(entry.id) ?? [])
      rowIds.push(versions[0]?.id ?? null)
      if (versions.length === 0) {
        files.push('missing')
        continue
      }
      const { at } = entry
      const taken = versions.filter((v) => v.updatedAt <= at)
      files.push(taken.length > 0 ? 'applied' : 'newer')
      // One change for each path the file's versions are at.
      const byPath = new Map<string, Change>()
      for (const v of taken) {
        const change = byPath.get(v.path) ?? {
          path: v.path,
          toPath: entry.to,
          at,
          file: true,
          entry: i,
        }
        byPath.set(v.path, change)
        placements.set(v.id, { version: v, change })
      }
      records.push(...byPath.values())
    }
    // A file's change that the folder's record covered when this batch was sent before is made too.
    records = records.filter((r) => !alreadyMade(r, made) && !folderCovering(r, madeFolders))

    // Every other live version a change reaches takes the change
    // `applyPathChangesToArrivals` would pick for it by its path and its own
    // stamp: the file change at it or else the deepest folder change above it.
    const changes = folderChanges.filter((c) => !madeFolders.includes(c))
    const reachable = [...records, ...changes]
    const candidates: Version[] = []
    for (const change of reachable) {
      candidates.push(...(await (change.file ? liveAt : liveUnder)(tx, change.path)))
    }
    for (const v of candidates) {
      if (placements.has(v.id)) continue
      placements.set(v.id, { version: v, change: pathChangeFor(v.path, reachable, v.updatedAt) })
    }
    records.push(...changes)

    const gone = await Promise.all(
      changes.flatMap((c) => (c.toPath === null ? [queryDirectoryByPath(tx, c.path)] : [])),
    )
    const aside = await moveFolders(
      tx,
      changes.flatMap((c) => (c.toPath === null ? [] : [{ from: c.path, to: c.toPath }])),
      gone.flatMap((dir) => (dir ? [dir.id] : [])),
    )

    const groups = new Map<string, { name: string; directoryId: string | null }>()
    const group = (name: string, directoryId: string | null) =>
      groups.set(`${directoryId ?? ''}\0${name}`, { name, directoryId })
    const dirId = async (path: string) =>
      path === '' ? null : (await getOrCreateDirectoryAtPath(tx, path)).id
    const trashed: string[] = []
    const trashEntries = new Map<
      string,
      { at: number; folder?: string; files: { ids: string[]; from: string }[] }
    >()
    const placed = new Map<string, { versions: Version[]; at: number }>()
    for (const { version: v, change } of placements.values()) {
      if (!change) {
        // It stays, in a folder at its old path, made anew where a move or a
        // delete took the one it was in.
        const directoryId = await dirId(dirOf(v.path))
        await tx.runAsync('UPDATE files SET directoryId = ? WHERE id = ?', directoryId, v.id)
        group(v.name, v.directoryId)
        group(v.name, directoryId)
        continue
      }
      const { at } = change
      const to = pathAfter(v.path, change)
      if (to === null) {
        if (v.trashed) continue
        group(v.name, v.directoryId)
        trashed.push(v.id)
        const folder = change.file ? folderCovering(change, folderChanges)?.path : change.path
        // A file trashed by itself is keyed by its entry, which no folder's path can equal.
        const id = `${at}\0${folder ?? `\0${change.entry}`}`
        const trashEntry = trashEntries.get(id) ?? { at, folder, files: [] }
        trashEntry.files.push({ ids: [v.id], from: dirOf(v.path) })
        trashEntries.set(id, trashEntry)
        continue
      }
      const known = placed.get(`${to}\0${at}`) ?? { versions: [], at }
      known.versions.push(v)
      placed.set(`${to}\0${at}`, known)
    }
    const folderPaths = new Map<string, string | undefined>()
    // Where a version is after the folder moves above, which can have taken it from `path`.
    const pathNow = async (v: Version) => {
      if (v.directoryId === null) return v.name
      if (!folderPaths.has(v.directoryId)) {
        folderPaths.set(v.directoryId, (await queryDirectoryById(tx, v.directoryId))?.path)
      }
      const dir = folderPaths.get(v.directoryId)
      return dir === undefined ? undefined : `${dir}/${v.name}`
    }
    for (const [key, { versions, at }] of placed) {
      const to = key.slice(0, key.indexOf('\0'))
      // Already there, as a batch sent again finds it.
      const newest = Math.max(...versions.map((v) => v.updatedAt))
      let there = newest >= at
      for (const v of versions) there = there && !v.trashed && (await pathNow(v)) === to
      if (there) continue
      for (const v of versions) group(v.name, v.directoryId)
      await untrash(
        tx,
        versions.filter((v) => v.trashed),
        to,
        at,
        now,
      )
      const directoryId = await dirId(dirOf(to))
      versions.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1))
      await writeRelocation(tx, versions, { name: nameOf(to), directoryId }, at, {
        keepSaved: true,
      })
      group(nameOf(to), directoryId)
    }
    for (const { at, folder, files: trashedFiles } of trashEntries.values()) {
      await trashWithFolder(tx, trashedFiles, at, folder)
    }
    // A folder of many files moved or deleted is then one record rather than one per file.
    await recordPathChanges(
      tx,
      records.filter((r) => !folderCovering(r, folderChanges)),
    )

    const failedImports: { id: string; type: string }[] = []
    // Where each deleted folder was moved aside to.
    const emptied = await Promise.all(
      gone.map(async (dir) => (dir ? (await queryDirectoryById(tx, dir.id))?.path : undefined)),
    )
    for (const path of emptied) {
      if (path !== undefined) failedImports.push(...(await removeEmptyTree(tx, path)))
    }
    // A merged folder's imports go on into the folder it joined. A folder
    // deleted inside it is removed above, before its imports would go along.
    for (const merged of aside) {
      await moveImportsOfMerged(tx, merged.aside, merged.to)
      failedImports.push(...(await removeEmptyTree(tx, merged.aside)))
    }
    await recalculateCurrentForGroups(tx, [...groups.values()])
    return { files, rowIds, trashed, failedImports }
  })
}

/**
 * The batch with each folder name as the library stores it. A name the
 * library cleans (`sanitizeDirectorySegment`) is cleaned, so a shell's " B"
 * is the library's "B" whether a folder entry moves a folder there or a file
 * entry makes it. A name that cleans to nothing, as "..." or " ", which the
 * library cannot store, is stored with each character percent-encoded, as
 * "%2E%2E%2E". Dropped from the path instead, it would name the folder
 * above, so the entry would move its files there, or move that folder
 * itself for a folder entry's old path. The encoding is the same on every
 * send, so a later entry from that folder finds the folder it made.
 */
function storable(sent: ProviderBatch): ProviderBatch {
  const folder = (path: string) =>
    path
      .split('/')
      .map((name) => sanitizeDirectorySegment(name) || encoded(name))
      .join('/')
  const file = (path: string) =>
    dirOf(path) === '' ? path : `${folder(dirOf(path))}/${nameOf(path)}`
  return {
    files: sent.files.map((f) => ({ ...f, to: f.to === null ? null : file(f.to) })),
    folders: sent.folders.map((f) => ({
      ...f,
      from: folder(f.from),
      to: f.to === null ? null : folder(f.to),
    })),
  }
}

/** `name` with every character percent-encoded, as the UTF-8 bytes of each. */
function encoded(name: string): string {
  const bytes = new TextEncoder().encode(name)
  return [...bytes].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('')
}

/** Every live version of the file `stackId`. */
function liveVersionsOf(tx: DatabaseAdapter, stackId: string): Promise<Version[]> {
  return tx.getAllAsync<Version>(
    `SELECT ${COLUMNS}, coalesce(d.path || '/', '') || f.name AS path
     FROM files f LEFT JOIN directories d ON d.id = f.directoryId
     WHERE f.stackId = ? AND ${LIVE}`,
    stackId,
  )
}

/**
 * The versions in the trash of each file of `stackIds`, with the path each
 * was trashed from. idx_files_stackId leaves out trashed rows, and
 * idx_files_trashed_stack holds only them.
 */
async function trashedVersionsOf(
  tx: DatabaseAdapter,
  stackIds: string[],
): Promise<Map<string, Version[]>> {
  const byStack = new Map<string, Version[]>()
  if (stackIds.length === 0) return byStack
  const rows = await tx.getAllAsync<Version & { stackId: string }>(
    `SELECT ${COLUMNS}, coalesce(nullif(f.trashedFrom, '') || '/', '') || f.name AS path,
       f.trashedFolder, f.trashedAt, f.stackId
     FROM files f INDEXED BY idx_files_trashed_stack
     WHERE f.trashedAt IS NOT NULL AND f.stackId IN (SELECT value FROM json_each(?))
       AND f.kind = 'file' AND f.deletedAt IS NULL`,
    JSON.stringify(stackIds),
  )
  for (const { stackId, ...version } of rows) {
    byStack.set(stackId, [...(byStack.get(stackId) ?? []), version])
  }
  return byStack
}

/**
 * Of a file's versions in the trash, the ones trashed with its newest, which
 * are the file as it was when it was trashed. Older versions that the daily
 * pass trashed while the file was live (`trashedAsOlderVersion`) are no part
 * of it, so a file whose own trash was deleted for good has none, whatever
 * older versions are still in the trash.
 *
 * The newest is the one stamped highest, not the one trashed last. A delete
 * a batch makes carries the shell's time, which can be earlier than the time
 * the older versions were trashed at. Where a file's versions sit in two
 * trash entries, as for one copy deleted in the app after the shell deleted
 * another, a later entry of the file takes out the copy deleted in the app.
 * One delete can give its versions
 * different trash entries, as where a folder deleted with the file held only
 * some of them, so they are matched by its time alone.
 */
function trashEntryOf(trashed: Version[]): Version[] {
  const own = trashed.filter(
    (v) => !trashedAsOlderVersion({ updatedAt: v.updatedAt, trashedAt: v.trashedAt ?? 0 }),
  )
  const newest = own.reduce<Version | undefined>(
    (n, v) =>
      n && (n.updatedAt > v.updatedAt || (n.updatedAt === v.updatedAt && n.id > v.id)) ? n : v,
    undefined,
  )
  return own.filter((v) => v.trashedAt === newest?.trashedAt)
}

/** The changes recorded at any of the times of `entries`, among them those of this batch sent before. */
async function recordedAt(tx: DatabaseAdapter, entries: { at: number }[]): Promise<PathChange[]> {
  if (entries.length === 0) return []
  const rows = await tx.getAllAsync<Omit<PathChange, 'file'> & { file: number }>(
    `SELECT path, toPath, at, file FROM path_changes WHERE at IN (SELECT value FROM json_each(?))`,
    JSON.stringify([...new Set(entries.map((e) => e.at))]),
  )
  return rows.map((r) => ({ ...r, file: r.file === 1 }))
}

/**
 * Whether the file change `change` was made by this batch sent before: it is
 * recorded as it is, or it is a file's change from its path to itself, as a
 * file a send before this one moved has, where a change recorded at the same
 * time put it at that path. Recording that one again would stamp another
 * device's older version arriving there with this time.
 */
function alreadyMade(change: PathChange, made: PathChange[]): boolean {
  return made.some(
    (r) =>
      same(r, change) ||
      (r.at === change.at &&
        change.path === change.toPath &&
        r.toPath !== null &&
        (r.file ? r.toPath === change.path : under(change.path, r.toPath))),
  )
}

const same = (a: PathChange, b: PathChange) =>
  a.path === b.path && a.toPath === b.toPath && a.at === b.at && a.file === b.file

/**
 * The folder change among `folders` that stands for the file's change
 * `change`: the deepest one above the file, where it is made at the same
 * time and puts the file where its own change does. The folder's record
 * then gives an arrival at the file's path the same place and time, so the
 * file's change is not recorded, and a file it deletes goes in the folder's
 * trash entry, which a restore of the folder finds by that record. Any other
 * file is recorded and trashed by itself.
 */
function folderCovering(change: PathChange, folders: PathChange[]): PathChange | undefined {
  const above = change.file ? pathChangeFor(change.path, folders) : undefined
  return above && above.at === change.at && pathAfter(change.path, above) === change.toPath
    ? above
    : undefined
}

/**
 * Whether the move of a file entry was made by this batch sent before: a
 * change recorded at its time put a file at its path, the file's own or
 * that of a folder above where it went. The file can have no live version
 * under its id by then, where the move put it on another file's name, and
 * what it has in the trash was there during that send too and stays.
 */
function sentBefore(entry: { to: string | null; at: number }, made: PathChange[]): boolean {
  const { to, at } = entry
  return (
    to !== null &&
    made.some(
      (r) => r.at === at && r.toPath !== null && (r.file ? r.toPath === to : under(to, r.toPath)),
    )
  )
}

/** Every live version of the file at `path`. */
function liveAt(tx: DatabaseAdapter, path: string): Promise<Version[]> {
  return tx.getAllAsync<Version>(
    `SELECT ${COLUMNS}, ? AS path
     FROM files f LEFT JOIN directories d ON d.id = f.directoryId
     WHERE f.name = ? AND coalesce(d.path, '') = ? AND ${LIVE}`,
    path,
    nameOf(path),
    dirOf(path),
  )
}

/**
 * Every live version under the folder at `path`, at any depth. Not those of
 * a folder whose name differs only in case, which `LIKE` would match
 * (`moveDirectoryTree`).
 */
function liveUnder(tx: DatabaseAdapter, path: string): Promise<Version[]> {
  return tx.getAllAsync<Version>(
    `SELECT ${COLUMNS}, d.path || '/' || f.name AS path
     FROM directories d CROSS JOIN files f ON f.directoryId = d.id
     WHERE (d.path = ? OR (d.path > ? || '/' AND d.path < ? || '0')) AND ${LIVE}`,
    path,
    path,
    path,
  )
}

/**
 * Moves each folder's row to where the shell has it, keeping its id, so a
 * placeholder the shell holds for it stays its own, and the folders in it go
 * along. Each is first moved aside, since one can be going to where another
 * is now, as for two folders swapped. One whose new path another folder has
 * stays aside, and its versions join that folder as they are placed.
 * Answers those, each with the path it was going to, for the caller to
 * remove once empty.
 *
 * The folders the batch deletes, `deleted`, leave their paths first too,
 * for the caller to remove. The batch can put a folder or a file at the path
 * of one, as for a folder deleted and another renamed to its name. Left
 * there, a folder moved to its path would merge into it and lose its own
 * id, and holding what was put there it would not be removed, so the
 * imports still running into it would go on.
 */
async function moveFolders(
  tx: DatabaseAdapter,
  moves: { from: string; to: string }[],
  deleted: string[],
): Promise<{ aside: string; to: string }[]> {
  const found: { id: string; from: string; to: string; aside: string }[] = []
  // Every id first, since moving a folder aside changes the paths in it.
  for (const move of moves) {
    const dir = await queryDirectoryByPath(tx, move.from)
    // A name no file manager makes, and a bound parameter would end at a NUL.
    if (dir) {
      found.push({
        id: dir.id,
        from: move.from,
        to: move.to,
        aside: `\u0001moving-${found.length}`,
      })
    }
  }
  for (const move of found) await moveDirectoryTree(tx, move.id, move.aside)
  // After the moved folders are out, so one moved out of a deleted folder is not taken along.
  for (const [n, id] of deleted.entries()) await moveDirectoryTree(tx, id, `\u0001deleted-${n}`)
  const left: { aside: string; to: string }[] = []
  // Shallowest first, so a folder's parent is in place. Of two folders moved
  // to one path, the one first by old path keeps its id, whatever the order sent.
  const depth = (path: string) => path.split('/').length
  found.sort((a, b) => depth(a.to) - depth(b.to) || (a.from < b.from ? -1 : 1))
  for (const move of found) {
    if (!(await moveDirectoryTree(tx, move.id, move.to))) {
      left.push({ aside: move.aside, to: move.to })
    }
  }
  return left
}

/**
 * Moves the imports still running into the folder left at `aside`, and into
 * each folder in it, to the folder of the same path under `to`, which that
 * folder was merged into, making it where the merge left none.
 */
async function moveImportsOfMerged(tx: DatabaseAdapter, aside: string, to: string): Promise<void> {
  const folders = await tx.getAllAsync<{ id: string; path: string }>(
    `SELECT d.id, d.path FROM directories d
     WHERE (d.path = ? OR (d.path > ? || '/' AND d.path < ? || '0'))
       AND (EXISTS (
           SELECT 1 FROM import_files i
           WHERE i.directoryId = d.id AND i.state IN ('pending', 'active'))
         OR EXISTS (SELECT 1 FROM imports im WHERE im.directoryId = d.id AND im.sealed = 0))`,
    aside,
    aside,
    aside,
  )
  for (const folder of folders) {
    const joined = await getOrCreateDirectoryAtPath(tx, to + folder.path.slice(aside.length))
    await moveImportsToDirectory(tx, folder.id, joined.id)
  }
}

/**
 * Takes these versions and their thumbnails out of the trash, for the caller
 * to place at `to` and stamp with the entry's time `at`.
 *
 * Where that puts them back where the delete took them from, at or under the
 * deleted folder, or at the file's own path for a batch's delete of the file
 * by itself, it records that delete as restored then, as a restore in the
 * app does, so another device's older file in that folder, or older version
 * of that file, that arrives later stays. A file put anywhere else leaves the
 * delete as it is, as `recordFolderRestoresOfTrashed` counts a restore
 * another device made. Counting it would let an older file that arrives in
 * the deleted folder afterwards stay live and make the folder again, while
 * the rest of its trash entry stays in the trash. An older version of the
 * moved file that arrives at its old path later goes to that trash entry
 * too, as it does after another device's restore and move, since an
 * arrival meets the folder's delete before the file's move.
 */
async function untrash(
  tx: DatabaseAdapter,
  versions: Version[],
  to: string,
  at: number,
  now: number,
): Promise<void> {
  if (versions.length === 0) return
  const ids = versions.map((v) => v.id)
  await recordFolderRestores(
    tx,
    versions.flatMap((v) => {
      if (v.trashedAt == null) return []
      if (v.trashedFolder) {
        const back = to === v.trashedFolder || under(to, v.trashedFolder)
        return back ? [{ path: v.trashedFolder, at: v.trashedAt, restoredAt: at }] : []
      }
      return to === v.path ? [{ path: v.path, file: true, at: v.trashedAt, restoredAt: at }] : []
    }),
  )
  await tx.runAsync(
    `UPDATE files SET trashedAt = NULL, trashedFrom = NULL, trashedFolder = NULL
     WHERE id IN (SELECT value FROM json_each(?))`,
    JSON.stringify(ids),
  )
  // A thumbnail's trash never leaves this device, as `trashFilesAndThumbnails` says.
  await tx.runAsync(
    `UPDATE files SET trashedAt = NULL, updatedAt = ?
     WHERE thumbForId IN (SELECT value FROM json_each(?))`,
    now,
    JSON.stringify(ids),
  )
}

/**
 * Deletes the folder at `path` and the folders under it that hold no live
 * file at any depth, and fails the imports still running into them. The
 * folder above `path` stays, as a deleted folder's parent does, and so does
 * a folder whose name differs only in case, which `LIKE` would match
 * (`moveDirectoryTree`).
 */
async function removeEmptyTree(
  tx: DatabaseAdapter,
  path: string,
): Promise<{ id: string; type: string }[]> {
  const empty = await tx.getAllAsync<{ id: string }>(
    `SELECT d.id FROM directories d
     WHERE (d.path = ? OR (d.path > ? || '/' AND d.path < ? || '0'))
       AND NOT EXISTS (
         SELECT 1 FROM directories c CROSS JOIN files f ON f.directoryId = c.id
         WHERE (c.path = d.path OR (c.path > d.path || '/' AND c.path < d.path || '0')) AND ${LIVE}
       )`,
    path,
    path,
    path,
  )
  const failed: { id: string; type: string }[] = []
  for (const dir of empty) {
    failed.push(...(await failImportFilesInDirectory(tx, dir.id, 'destination-deleted')))
  }
  await tx.runAsync(
    `DELETE FROM directories WHERE id IN (SELECT value FROM json_each(?))`,
    JSON.stringify(empty.map((d) => d.id)),
  )
  return failed
}
