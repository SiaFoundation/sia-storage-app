/*
 * What was done in the File Explorer folder while the provider was not
 * running, found by comparing two states rather than by replaying steps.
 *
 * The rows say where each item was when the folder and the library last
 * agreed, by NTFS reference number (`agreedState.ts`), and the folder says where
 * each reference number is now. Windows gives an ordinary user a change
 * journal with reference numbers, parents, reasons and times but no names,
 * so the steps in between cannot be told, and the journal is used only for
 * which reference numbers changed and when (`journal.ts`). `compare` turns
 * the two states into one batch for the library, file entries by item id and
 * folder entries by old path (`applyProviderBatch`), and the bytes to put at
 * a path with their time. Each line of `compare` is one rule.
 *
 * A row whose reference number is still in the folder:
 *  1. At the same path in the same folder with the same bytes: nothing.
 *  2. At another path: placed at its path now, at its own last rename time
 *     or that of the folder above it that moved.
 *  3. A file whose bytes changed: its bytes put at its path now, at its last
 *     write time.
 * A file row whose reference number is gone:
 *  4. A file with no row at its name, in the folder its row has by reference
 *     number: saved, not deleted, as a save by replacement.
 *  5. Otherwise the one file with no row that has its creation time, where no
 *     other gone row has that time: placed at that file's path and saved by
 *     it, as a save by replacement and then a rename.
 *  6. Otherwise, in a folder that is gone: deleted with that folder, at its time.
 *  7. Otherwise: deleted on its own, at the time it was deleted or left the
 *     root, or that of the gone folder its last journal record puts it in.
 * An item with no row, not taken by 4 or 5:
 *  8. One whose reference number is a deleted row's: put back from the
 *     Recycle Bin.
 *  9. A folder: nothing of its own. The library makes it where a file ends
 *     up in it.
 *  10. A file: a new file, whose bytes are put at its path at its last write
 *     time.
 *
 * With a journal only what it lists is compared, with every row under a
 * folder that moved or is gone and everything in a folder with no row,
 * which came in whole. With a gap everything is. A change the journal gives
 * no time, every change with a gap, takes the time this start began, so it
 * counts as made then against another device's. A folder or file that
 * could not be read is left out with everything under it.
 */
import type { ProviderItem } from '@siastorage/core/types'
import type { ChangeTimes } from './journal'
import { type SavedPut, type Row, rowPaths, type SentBatch } from './agreedState'

/** A file or folder in the folder now, by reference number. */
export type FolderNode = {
  ref: string
  /** The reference number of the folder holding it, the root's at the top. */
  parent: string
  name: string
  /** Its path from the top of the folder, with '/'. */
  path: string
  directory: boolean
  /** Creation time, as the rows hold it. */
  born: string
  /** The item id its placeholder holds, '' for a plain file or folder. */
  id: string
  /** For a file, whether its bytes differ from the version its placeholder names. Always for a plain file. */
  changed: boolean
  /** A file whose placeholder names no item: the backup of a save by replacement, marked while the provider ran. */
  unnamed?: boolean
  size: number
}

/**
 * `unreadable` holds the paths, with '/', of the folders and files that
 * could not be read, whose rows and items the comparison leaves out with
 * everything under them, since not being able to read one is not a delete.
 * `skipped` holds the paths the journal position was saved past: those
 * that could not be read then, and the files whose put failed. The journal
 * does not list a change made under one before then, so the comparison
 * takes every row and item under it, by its old path or where it is now, as
 * changed, as it takes every one at a gap.
 */
export type FolderSnapshot = {
  root: string
  items: Map<string, FolderNode>
  unreadable?: string[]
  skipped?: string[]
}

export type JournalTimes = ReadonlyMap<string, ChangeTimes> | 'gap'

/**
 * Bytes to send: the file at `path`, at `at`, the reference number and
 * creation time of the file, and the content version they were edited from,
 * which the library stamps them later than where it is at `path`.
 */
export type Put = { path: string; at: number; ref: string; born: string; base?: string }

export type Plan = SentBatch & { puts: Put[] }

const latest = (...times: (number | undefined)[]) => {
  const known = times.filter((t): t is number => t !== undefined)
  return known.length === 0 ? undefined : Math.max(...known)
}

/**
 * The batch and the bytes to send for what changed in `folder` since `rows`
 * were written, `reset` where the root is not the one `root` recorded, or
 * `rebuild` where there are no rows to compare. `started` is when this start
 * began.
 */
export function compare(
  rows: Row[],
  folder: FolderSnapshot,
  journal: JournalTimes,
  root: string,
  started: number,
): Plan | 'reset' | 'rebuild' {
  if (!rows.some((row) => row.state !== 'pending')) return 'rebuild'
  const plan: Plan = { batch: { files: [], folders: [] }, rows: [], puts: [] }
  // A root whose reference number could not be read is a folder that could
  // not be read, which says nothing of what is in it.
  if (folder.root === '') return plan
  if (root !== '' && root !== folder.root) return 'reset'
  const times = (ref: string | undefined) =>
    journal === 'gap' || !ref ? undefined : journal.get(ref)
  const listed = (ref: string) => journal === 'gap' || journal.has(ref)
  const { items } = folder
  // A backup the provider marked before it stopped is its row's file no
  // more, and the file at the row's name is the save, as rule 4 takes it.
  const present = (ref: string | undefined) => {
    const item = ref === undefined ? undefined : items.get(ref)
    return item !== undefined && !item.unnamed
  }
  const byId = new Map(rows.map((row) => [row.id, row]))

  const nowPath = (ref: string) => (ref === folder.root ? '' : items.get(ref)?.path)
  const rowPath = rowPaths(rows)

  const unreadable = folder.unreadable ?? []
  const shut = new Set(
    [...items.values()].filter((i) => unreadable.includes(i.path)).map((i) => i.ref),
  )
  const under = (paths: string[], path: string | undefined) =>
    path !== undefined && paths.some((u) => u === '' || path === u || path.startsWith(`${u}/`))
  const unread = (path: string | undefined) => under(unreadable, path)
  const skipped = (path: string | undefined) => under(folder.skipped ?? [], path)
  const ancestors = (row: Row) => {
    const up: Row[] = []
    for (let at = row.parentId && byId.get(row.parentId); at && up.length < rows.length;) {
      up.push(at)
      at = at.parentId ? byId.get(at.parentId) : undefined
    }
    return up
  }
  const leftOut = (row: Row) =>
    unread(rowPath(row)) || [row, ...ancestors(row)].some((up) => shut.has(up.ref))
  /** The reference numbers of the rows left out, whose items are left out too. */
  const out = new Set<string>(shut)

  // A row with no reference number takes that of its placeholder at its path.
  const placeholders = new Map<string, FolderNode[]>()
  for (const i of items.values()) {
    if (i.id) placeholders.set(i.id, [...(placeholders.get(i.id) ?? []), i])
  }
  const placed: Row[] = []
  for (const row of rows) {
    if (row.state !== 'placed') continue
    if (leftOut(row)) {
      if (row.ref) out.add(row.ref)
      continue
    }
    const at = rowPath(row)
    const ref = row.ref || placeholders.get(row.id)?.find((i) => i.path === at)?.ref
    if (ref && at !== undefined) placed.push({ ...row, ref })
  }
  const byRef = new Map(placed.map((row) => [row.ref, row]))
  /** Each compared row's reference number, by its id, the one it took from its placeholder included. */
  const refOf = new Map(placed.map((row) => [row.id, row.ref]))
  const deleted = new Map(
    rows.flatMap((row) => (row.state === 'deleted' && row.ref ? [[row.ref, row]] : [])),
  )
  const parentRef = (row: Row) => (row.parentId === null ? folder.root : refOf.get(row.parentId))
  /**
   * Whether a present row's item has another folder or name now. Where the
   * row's folder has no reference number, its folder is the same where it
   * has the path the folder's row has.
   */
  const ownMove = (row: Row) => {
    const item = items.get(row.ref) as FolderNode
    const dir = parentRef(row)
    const parent = row.parentId === null ? undefined : byId.get(row.parentId)
    const same = dir ? item.parent === dir : parent && nowPath(item.parent) === rowPath(parent)
    return !same || item.name !== row.name
  }
  /**
   * Whether the folder of a row above another is gone. Only a compared row
   * can say so: a pending one, or one with no reference number, says
   * nothing of where its folder is.
   */
  const goneFolder = (up: Row) => refOf.has(up.id) && !present(refOf.get(up.id))
  const examinedRow = (row: Row) =>
    listed(row.ref) ||
    skipped(rowPath(row)) ||
    skipped(nowPath(row.ref)) ||
    ancestors(row).some((up) => {
      const ref = refOf.get(up.id) ?? up.ref
      return listed(ref) && (!present(ref) || ownMove({ ...up, ref }))
    })
  const examinedItem = (item: FolderNode) => {
    if (listed(item.ref) || skipped(item.path)) return true
    for (let at = items.get(item.parent); at; at = items.get(at.parent)) {
      if (!byRef.has(at.ref)) return true
    }
    return false
  }
  /**
   * When `ref` went, or the gone folder its last journal record puts it in
   * did. A folder with no record, one under a folder that left the root,
   * takes the time of the gone folder its row is in.
   */
  const goneAt = (ref: string, depth = 0): number | undefined => {
    const t = times(ref)
    if (t?.gone !== undefined || depth > rows.length) return t?.gone
    const row = t ? undefined : byRef.get(ref)
    const up = t ? t.parent : row && parentRef(row)
    if (!up || up === folder.root || present(up)) return undefined
    return goneAt(up, depth + 1)
  }

  const folderEntry = (from: string, to: string | null, at: number | undefined) =>
    plan.batch.folders.push({ from, to, at: at ?? started })
  const file = (row: Row, to: string | null, at: number | undefined) =>
    plan.batch.files.push({ id: row.id, to, at: at ?? started })
  const put = (item: FolderNode, at: number | undefined, base?: string) =>
    plan.puts.push({
      path: item.path,
      at: at ?? started,
      ref: item.ref,
      born: item.born,
      base,
    })
  const examined = placed.filter(examinedRow)
  /**
   * The times of the moves that took `item` to its path, each undefined where
   * the journal has none: its own last rename where `own`, that of each
   * folder above it that moved on its own, to its old path or not, and the
   * last rename the journal has of each folder above it with no placed row.
   * That last is a folder a put of an earlier start made, whose row stays
   * pending until the rebuild after it, or one made or moved in since. Moved
   * after the put, its time is what puts the file after the put's version,
   * which the library stamps later than the file's own rename.
   */
  const moves = (item: FolderNode, own: boolean) => {
    const at = own ? [times(item.ref)?.renamed] : []
    for (let up = items.get(item.parent); up; up = items.get(up.parent)) {
      const upRow = byRef.get(up.ref)
      const renamed = times(up.ref)?.renamed
      if (upRow ? ownMove(upRow) : renamed !== undefined) at.push(renamed)
    }
    return at
  }

  for (const row of examined) {
    const item = present(row.ref) ? items.get(row.ref) : undefined
    if (!item || item.directory !== row.directory) continue
    const { path } = item
    const own = ownMove(row)
    const moved = moves(item, own)
    // Rule 2. An item moved into another folder at its old folder's path, as
    // a new folder made where one was deleted, is placed too, or the old
    // folder's delete would reach it there, and so is each file under it.
    if (path !== rowPath(row) || moved.length > 0) {
      if (row.directory && own) folderEntry(rowPath(row) as string, path, latest(...moved))
      else if (!row.directory) file(row, path, latest(...moved))
      if (own) plan.rows.push({ id: row.id, to: path })
    }
    // Rule 3.
    if (!row.directory && item.changed) put(item, times(row.ref)?.written, row.version)
  }

  const gone = examined.filter((row) => !present(row.ref))
  const taken = new Set<string>()
  // A placeholder with no row is another item's copy, as a program's backup is.
  const free = (item: FolderNode) =>
    !item.directory &&
    !item.id &&
    !byRef.has(item.ref) &&
    !deleted.has(item.ref) &&
    !taken.has(item.ref)
  // Rules 4 and 5 look a file up by its folder and name, and by its
  // creation time, rather than look through every item for every gone row.
  const byName = new Map<string, FolderNode[]>()
  const byBorn = new Map<string, FolderNode[]>()
  for (const i of items.values()) {
    if (!free(i)) continue
    const name = `${i.parent}/${i.name.toLowerCase()}`
    byName.set(name, [...(byName.get(name) ?? []), i])
    if (i.born) byBorn.set(i.born, [...(byBorn.get(i.born) ?? []), i])
  }
  /** How many gone file rows have each creation time. */
  const goneBorn = new Map<string, number>()
  for (const row of gone) {
    if (!row.directory && row.born) goneBorn.set(row.born, (goneBorn.get(row.born) ?? 0) + 1)
  }
  /**
   * Rules 4 and 5: the file `item` took the place of `row`'s. It is placed
   * where it moved on its own, which `own` says, or where its path is not the
   * row's, which for rule 4 a move of its folder or another case of its name
   * makes, at that time.
   */
  const saved = (row: Row, item: FolderNode, own: boolean) => {
    taken.add(item.ref)
    if (own || item.path !== rowPath(row)) file(row, item.path, latest(...moves(item, own)))
    plan.rows.push({ id: row.id, to: item.path, ref: item.ref, born: item.born })
    put(item, times(item.ref)?.written, row.version)
  }
  const left: Row[] = []
  // Rule 4, in the folder the row's parent is, by reference number, with the
  // name compared without case and the new file's name sent.
  for (const row of gone) {
    const dir = parentRef(row)
    const open = !row.directory && dir !== undefined && (dir === folder.root || present(dir))
    const at = open ? byName.get(`${dir}/${row.name.toLowerCase()}`)?.find(free) : undefined
    if (at) saved(row, at, at.name !== row.name)
    else left.push(row)
  }
  // Rule 5, where no other gone row, one rule 4 took included, has the time.
  const rest: Row[] = []
  for (const row of left) {
    const same = row.directory || !row.born ? [] : (byBorn.get(row.born) ?? []).filter(free)
    const unique = goneBorn.get(row.born) === 1
    if (same.length === 1 && unique) {
      saved(row, same[0], true)
    } else rest.push(row)
  }
  // Rules 6 and 7.
  for (const row of rest) {
    let top: Row | undefined
    for (const up of ancestors(row)) {
      if (!goneFolder(up)) break
      top = up
    }
    const at = goneAt(top ? (refOf.get(top.id) as string) : row.ref)
    // A file moved into a folder that cannot be read is missing as a
    // deleted one is, and only the journal tells the two apart.
    if (unreadable.length > 0 && at === undefined) continue
    plan.rows.push({ id: row.id, to: null })
    if (top) {
      if (!row.directory) file(row, null, at)
    } else if (row.directory) {
      folderEntry(rowPath(row) as string, null, at)
    } else file(row, null, at)
  }

  /**
   * When `item` came to its path: its own last rename, or the put-back of a
   * folder above it, which leaves no record of its own for what is in it.
   * Its own rename can be older than the delete the put-back undoes, which
   * the library would then keep it in.
   */
  const arrived = (item: FolderNode) => {
    const moved = [times(item.ref)?.renamed]
    for (let up = items.get(item.parent); up; up = items.get(up.parent)) {
      if (deleted.has(up.ref)) moved.push(times(up.ref)?.renamed)
    }
    return latest(...moved)
  }

  // Rules 8 to 10.
  for (const item of items.values()) {
    if (byRef.has(item.ref) || taken.has(item.ref) || out.has(item.ref) || !examinedItem(item))
      continue
    const back = deleted.get(item.ref)
    if (back && back.directory === item.directory) {
      // A folder above it with a row that moved since counts too, or another
      // device's version saved before that move stays where the file was.
      if (!item.directory) file(back, item.path, latest(arrived(item), ...moves(item, true)))
      // Its bytes, where they changed, as rule 3 puts them.
      if (!item.directory && item.changed) put(item, times(item.ref)?.written, back.version)
      plan.rows.push({ id: back.id, to: item.path })
    } else if (!item.directory && item.changed) {
      // A file moved in has no write record since, only its move.
      put(item, latest(times(item.ref)?.written, arrived(item)))
    }
  }
  return plan
}

/**
 * Whether the library took the bytes being sent when the provider stopped:
 * whether `there`, its file at the path sent, has the content version sent
 * and a `modifiedAt` not before the time sent. Not before rather than equal,
 * since the library stamps bytes later than their time where the version
 * they were edited from is later. Another device's later version of the same
 * size can be there instead, and taken for these bytes it would become the
 * base the file is sent again over. A file it did not take is compared as
 * one with no row.
 */
export function tookPut(put: SavedPut, there: ProviderItem | undefined): there is ProviderItem {
  return (
    there !== undefined &&
    there.size === put.size &&
    there.contentVersion === put.version &&
    there.modifiedAt >= put.at
  )
}
