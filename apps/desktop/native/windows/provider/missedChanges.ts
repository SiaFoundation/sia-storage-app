/*
 * The missed-changes pass: sends what was done in the File Explorer folder
 * that the provider did not send as it happened (`stateDiff.ts` finds it), in
 * an order that holds up to a stop at any point. `refresh` in `folder.ts`
 * runs it at every rebuild, which is each start and each time a running
 * provider rebuilds, as after the daemon's link opens again or Windows
 * reports a callback lost.
 *
 * The batch is saved in the agreed-state file (`agreedState.ts`) before it is
 * sent and dropped once the rows it changes are written. A start after a
 * stop in between sends it again, which changes nothing in the library, and
 * writes those rows before it compares them with the folder, which changes
 * made since then are compared against. Bytes go one file at a time, each
 * saved in the agreed-state file with the path, time, size and content
 * version sent, which the next start settles against the library
 * (`tookPut`).
 */
import type { ProviderBatch, ProviderBatchOutcome, ProviderItem } from '@siastorage/core/types'
import { logger } from '@siastorage/logger'
import { type Row, type AgreedState, rowPaths, type SentBatch } from './agreedState'
import {
  compare,
  type FolderSnapshot,
  type FolderNode,
  type JournalTimes,
  type Put,
  tookPut,
} from './stateDiff'

/** The reference number, creation time, size and content version of the bytes a put sends. */
export type PutSource = { ref: string; born: string; size: number; version: string }

type MissedChangesDeps = {
  agreed: AgreedState
  /**
   * When this start began, before it read the folder. A change the journal
   * gives no time counts as made then, and one made after the folder was
   * read, which the next start sends with its own time, comes later.
   */
  started: number
  /** The folder as it is now. */
  folder(): FolderSnapshot
  journal(): Promise<JournalTimes>
  /** Every item the library lists. */
  list(): Promise<ProviderItem[]>
  applyBatch(batch: ProviderBatch): Promise<{ files: ProviderBatchOutcome[] }>
  /**
   * Sends the bytes of `put`, and answers the item they are now a version of.
   * Calls `sending` with the file it reads them from just before it sends
   * them, which a change made since the folder was read can have replaced.
   */
  put(put: Put, sending: (file: PutSource) => void): Promise<ProviderItem>
  /**
   * Makes the placeholder of the file `id` the placeholder of the library's
   * `item`. False where Windows refused it, and the placeholder keeps `id`.
   */
  retag(id: string, item: ProviderItem): boolean
}

/** Each library item by its path from the top, with '/'. */
export function byPath(items: ProviderItem[]): Map<string, ProviderItem> {
  const byId = new Map(items.map((item) => [item.id, item]))
  const paths = new Map<string, ProviderItem>()
  for (const item of items) {
    const names = [item.name]
    let up = item.parentId === null ? undefined : byId.get(item.parentId)
    while (up && names.length <= items.length) {
      names.unshift(up.name)
      up = up.parentId === null ? undefined : byId.get(up.parentId)
    }
    if (up === undefined) paths.set(names.join('/'), item)
  }
  return paths
}

/** Sends what was done in the folder while the provider was not running, and answers whether it sent anything. */
export async function sendMissedChanges(deps: MissedChangesDeps): Promise<boolean> {
  const { agreed } = deps
  let sent = false
  const folder = deps.folder()
  const again = agreed.sent()
  // What of the batch sent again waits for a retag, which the rest of the
  // pass keeps in the saved batch beside its own.
  let held: SentBatch | null = null
  if (again) {
    await deps.applyBatch(again.batch)
    held = commit(agreed, again, await deps.list(), folder, deps.retag)
    agreed.setSent(held)
    sent = true
  }
  const savedPut = agreed.savedPut()
  if (savedPut) {
    const there = byPath(await deps.list()).get(savedPut.path)
    if (tookPut(savedPut, there)) agreed.write(placed(there, savedPut))
    agreed.setSavedPut(null)
  }
  const plan = compare(agreed.all(), folder, await deps.journal(), agreed.rootRef(), deps.started)
  if (plan === 'reset') {
    logger.warn('folder', 'root_replaced')
    agreed.clear()
  }
  if (folder.root) agreed.setRootRef(folder.root)
  if (plan === 'reset' || plan === 'rebuild') return sent
  const { batch, rows: changed } = plan
  // An entry this pass sends for a file replaces its held one, which sent
  // again at the next start would move the file back to where it was.
  if (held) held = without(held, new Set(batch.files.map((f) => f.id)))
  if (batch.files.length + batch.folders.length > 0) {
    agreed.setSent(joined(held, { batch, rows: changed }))
    const { files } = await deps.applyBatch(batch)
    const count = (outcome: string) => files.filter((a) => a === outcome).length
    logger.info('folder', 'missed_changes_sent', {
      files: files.length,
      folders: batch.folders.length,
      newer: count('newer'),
      missing: count('missing'),
    })
    const refused = commit(agreed, { batch, rows: changed }, await deps.list(), folder, deps.retag)
    agreed.setSent(joined(held, refused))
    sent = true
  } else if (changed.length > 0) {
    const refused = commit(agreed, { batch, rows: changed }, await deps.list(), folder, deps.retag)
    agreed.setSent(joined(held, refused))
  }
  for (const put of plan.puts) {
    const { path, at } = put
    let file: PutSource | undefined
    // One that fails, as one the daemon refuses, leaves its file unsent, as
    // the running provider does, and the rest are still sent. Its record
    // goes, or the next start would take the file the library has at its
    // path for these bytes.
    const item = await deps
      .put(put, (sending) => {
        file = sending
        agreed.setSavedPut({ ...sending, path, at })
      })
      .catch((e) => {
        logger.error('folder', 'put_failed', { error: e as Error })
        agreed.setSavedPut(null)
      })
    if (!item || !file) continue
    // Placed before the saved put goes, so a stop between the two leaves a
    // row that knows the file, which a delete made after is compared with.
    agreed.write(placed(item, file))
    agreed.setSavedPut(null)
    sent = true
  }
  return sent
}

const dirOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0))

/** The row of the file the library has as `item`, with the reference number and creation time of the file put. */
function placed(item: ProviderItem, { ref, born }: { ref: string; born: string }): Row {
  const { id, parentId, name, contentVersion: version } = item
  return { id, parentId, name, directory: false, version, ref, born, state: 'placed' }
}

/**
 * Writes where each row a batch changed ends up, by the library's folder at
 * its path, and answers the part of the batch to send again at the next
 * start, or null where there is none. A folder on the way the rows do not
 * have, as one made while the provider was not running, gets a pending row
 * with the reference number of the folder at that path in `folder`, or none
 * where it is gone since. The rebuild after the pass places it. Until then a
 * start after a stop compares everything in it, as for a folder with no row,
 * and reaches the files in it the pass had not put yet. A row whose folder
 * the library does not list is dropped, and the rebuild that follows writes
 * it.
 *
 * The library keeps a file the batch moved under another id where another
 * device's later version stayed at the old path with the file's id. The
 * file's row and placeholder then take the id the library keeps at the file's
 * new path, where that item holds the row's version, or the next change sent
 * by the old id would reach the other device's version. A file under a moved
 * folder has an entry of its own in the batch, though its row does not
 * change, so it is covered too. Where the old path differs from the new one
 * only in letter case, Windows cannot show the two side by side, and the
 * library's item at the new path would never be placed while the
 * placeholder there names the old id.
 */
function commit(
  agreed: AgreedState,
  sent: SentBatch,
  items: ProviderItem[],
  folder: FolderSnapshot,
  retag: MissedChangesDeps['retag'],
): SentBatch | null {
  const paths = byPath(items)
  const here = new Map<string, FolderNode>()
  for (const item of folder.items.values()) if (item.directory) here.set(item.path, item)
  for (const { id, to, ref, born } of sent.rows) {
    const row = agreed.get(id)
    if (!row) continue
    if (to === null) {
      agreed.markDeleted(id)
      continue
    }
    const dir = dirOf(to)
    const parent = dir === '' ? null : paths.get(dir)
    if (parent === undefined) {
      agreed.drop(id)
      continue
    }
    for (let at = dir; at !== '' && !agreed.get(paths.get(at)?.id ?? ''); at = dirOf(at)) {
      const up = paths.get(at)
      if (!up) break
      const above = paths.get(dirOf(at))
      const there = here.get(at)
      agreed.write({
        id: up.id,
        parentId: above?.id ?? null,
        name: up.name,
        directory: true,
        version: '',
        ref: there?.ref ?? '',
        born: there?.born ?? '',
        state: 'pending',
      })
    }
    const { deletedAt: _deletedAt, ...kept } = row
    agreed.write({
      ...kept,
      ...(ref !== undefined && { ref, born: born ?? '' }),
      parentId: parent?.id ?? null,
      name: to.slice(dir === '' ? 0 : dir.length + 1),
      state: 'placed',
    })
  }
  // The old id's row goes after the new one is written and the placeholder
  // retagged, so a stop between them leaves the file a row that the batch
  // sent again finds. Windows refuses the retag of a file a program holds
  // open, and the row then keeps the old id and the file's entry is answered,
  // so the next start sends it again and tries the retag once more. A row
  // under the new id would name a placeholder that still serves the old id's
  // bytes.
  const refused: ProviderBatch['files'] = []
  for (const entry of sent.batch.files) {
    const { id, to } = entry
    const row = agreed.get(id)
    const there = to === null ? undefined : paths.get(to)
    if (!row || row.directory || row.state !== 'placed' || !there || there.id === id) continue
    if (there.contentVersion !== row.version) continue
    const before = agreed.get(there.id)
    agreed.write({ ...row, id: there.id })
    if (retag(id, there)) {
      agreed.drop(id)
      continue
    }
    if (before) agreed.write(before)
    else agreed.drop(there.id)
    refused.push(entry)
  }
  reparentToRemadeFolders(agreed, items, paths)
  if (refused.length === 0) return null
  const ids = new Set(refused.map((f) => f.id))
  return { batch: { files: refused, folders: [] }, rows: sent.rows.filter((r) => ids.has(r.id)) }
}

/** `held` without the entries and rows of the files in `ids`, or null where none is left. */
function without(held: SentBatch, ids: ReadonlySet<string>): SentBatch | null {
  const files = held.batch.files.filter((f) => !ids.has(f.id))
  if (files.length === 0) return null
  return { batch: { files, folders: [] }, rows: held.rows.filter((r) => !ids.has(r.id)) }
}

/** The batch to save for a resend, from a part held from the batch sent again and one this pass sent. */
function joined(held: SentBatch | null, next: SentBatch | null): SentBatch | null {
  if (!held || !next) return held ?? next
  return {
    batch: { files: [...held.batch.files, ...next.batch.files], folders: next.batch.folders },
    rows: [...held.rows, ...next.rows],
  }
}

/**
 * Gives each folder row whose id the library no longer lists the id of the
 * library's folder at the row's path, and the rows in it that folder as
 * their parent. A folder the batch moves keeps its id where the library has
 * it. One another device trashed or renamed meanwhile the library makes
 * again at the path the batch names, with a new id, and the rows in it would
 * otherwise name a folder that is gone, which the rebuild drops, leaving
 * them with no path to be compared at.
 */
function reparentToRemadeFolders(
  agreed: AgreedState,
  items: ProviderItem[],
  paths: Map<string, ProviderItem>,
): void {
  const listed = new Set(items.map((item) => item.id))
  const all = agreed.all()
  const byId = new Map(all.map((row) => [row.id, row]))
  const pathOf = rowPaths(all)
  const moved = new Map<string, string>()
  for (const row of all) {
    if (!row.directory || row.state === 'deleted' || listed.has(row.id)) continue
    const path = pathOf(row)
    const now = path === undefined ? undefined : paths.get(path)
    if (now?.kind === 'dir') moved.set(row.id, now.id)
  }
  if (moved.size === 0) return
  for (const row of all) {
    const id = moved.get(row.id)
    const parentId = row.parentId === null ? null : (moved.get(row.parentId) ?? row.parentId)
    if (id === undefined && parentId === row.parentId) continue
    // The library's folder can have a row already, a pending one the batch's
    // move of a file into it wrote.
    if (id === undefined || !byId.has(id)) agreed.write({ ...row, id: id ?? row.id, parentId })
  }
  // After the writes, since each goes to disk on its own. A stop between a
  // drop and the write would leave the rows in the folder with no path to compare.
  for (const id of moved.keys()) agreed.drop(id)
}
