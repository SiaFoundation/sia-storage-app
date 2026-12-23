/*
 * The library's folder in File Explorer: what it holds, and what to do about
 * each change to it from either side.
 *
 * It does what the File Provider extension does on macOS, in the shape
 * Windows asks for. The library's side arrives as items the daemon lists and
 * as its change feed, and each one becomes a placeholder, a move, a new
 * version or a removal in the folder. The folder's side arrives three ways.
 * Windows calls back about a placeholder that was read, opened, closed,
 * renamed, deleted or dehydrated. A path that changed on disk is examined,
 * which finds a file created or saved there, one moved out, and one pinned or
 * freed in Explorer. And the daemon asks over its mount link for files to be
 * dehydrated, handed back or listed.
 *
 * A placeholder's identity holds the item id, the content version its bytes
 * belong to and, while the file is out of sync, what tells its bytes from a
 * save, and Windows marks a file not in sync when it is written to, so
 * `refresh` rebuilds everything from the folder and the daemon's list. A
 * file's identity also names the library that had its bytes, which count
 * as the daemon's only there. A library that replaced it, as any reset does,
 * never had them, so to it they are a save, which the folder sends.
 *
 * The provider also keeps rows of where each item was when the folder and
 * the library last agreed, with its NTFS reference number (`agreedState.ts`),
 * written once an item is placed or moved from the library and once the
 * daemon accepts a change made here. A rebuild compares them with the folder
 * to find what was done here that the library has not taken, made while the
 * provider or the daemon was not running, or whose call or callback was
 * lost, and sends it with the times the volume's change journal recorded
 * (`missedChanges.ts`). An item without a row takes the library's name and
 * place.
 *
 * An item is left out of the folder when Windows cannot hold its name, when
 * its name holds a path separator, or when another item or a file made here
 * already has its path, including by a name that differs only in case, and so
 * is everything in a folder that is left out. Two items the library gave each
 * other's paths both keep the path they had. A rename to a path over 1,023
 * characters from the drive's root, which its callback cannot carry, is sent
 * by the rebuild it calls for. The Recycle Bin keeps a file sent to it as a
 * plain file, and deletes one whose bytes are not on this PC outright. A file
 * put back from it is known by its NTFS reference number, which the row of a
 * deleted item keeps for as long as the library's trash keeps a file, and is
 * taken back out of the library's trash by the version it held, or kept as
 * the item where the library has it live. Where the trash no longer holds
 * that version, it is sent as a new file. A backup a program leaves of a file
 * it saved by swapping a new one in is sent as a new file if it is still
 * there a moment later. A path the file system holds and Windows cannot name
 * is left as it is. A file added to the library on this PC outside the folder
 * cannot be read here until it has uploaded. A folder the library moved
 * while a program holds a file in it open stays where it is until the next
 * rebuild. A save that keeps a file's number, size and time, made once the
 * file's previous save was sent and before that version has uploaded, is not
 * seen, since Windows has no mark of its own left to show it. Nor is one
 * made to any file in the instant between the check for a save and the
 * file's removal when the library drops it, or in the instant between a
 * file's last USN check and the update marking it. Signing out, and a reset
 * of the library, take the folder down as `teardown.ts` says. A
 * program's lock and temporary files (`~$*`, `*.tmp`), a browser's download in
 * progress (`*.crdownload`, `*.part`) and Explorer's own files
 * (`desktop.ini`, `Thumbs.db`) stay on this PC.
 */
import { createHash } from 'node:crypto'
import {
  type BigIntStats,
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import {
  type ProviderChanges,
  type ProviderItem,
  type ProviderPage,
  type ProviderRangeResult,
  type ProviderWriteResult,
  parseDirectoryProviderId,
  WORKING_SET_ID,
} from '@siastorage/core/types'
import { anchorLibrary } from '@siastorage/core/app/providerAnchor'
import { TRASH_AUTO_PURGE_AGE } from '@siastorage/core/config'
import { logger } from '@siastorage/logger'
import type { MountRequestFrame } from '@siastorage/node-adapters/mountLink'
import { Callback, type CloudEvent, type CloudFiles, type Placeholder } from './cloudFiles'
import { type PutSource, sendMissedChanges } from './missedChanges'
import {
  type ChangeTimes,
  currentPosition,
  type JournalPosition,
  readSince,
  type ChangeJournal,
} from './journal'
import { type Row, type AgreedState, rowPaths } from './agreedState'
import type { FolderSnapshot, FolderNode, Put } from './stateDiff'

/** Bytes asked of the daemon per call. Each transfer restarts the system's 60 second fetch timeout. */
const FETCH_CHUNK = 4 * 1024 * 1024

/** How many times `markUnlessSaved` tries a mark refused while the file's bytes stay the same. */
const MARK_TRIES = 3

/** One file or folder in the sync root, by the id the daemon names it by. */
type Entry = {
  id: string
  /** Path under the root. */
  rel: string
  directory: boolean
  /** The content version the placeholder's bytes belong to. */
  version: string
  /** `signature` of the file when the daemon last had its bytes. Empty when that is not known. */
  sent: string
  /**
   * An item of the library waiting for a program to close the file: another
   * device's newer version, or the same version at a path the file could not
   * be moved to while it was open.
   */
  newer?: ProviderItem
  /**
   * The library dropped the item and `remove` could not take its file or
   * folder yet. It stays an entry so that its path counts as taken and its
   * close is seen.
   */
  dropped?: true
}

/** A file's rename or delete that the daemon has not been told of yet. */
type Change = {
  entry: Entry
  /** The path the file left. */
  rel: string
  /** Where a rename put it. */
  to?: string
  /** Deleted, outright or after the rename. */
  gone: boolean
  /** When the daemon is told, in milliseconds since 1970. */
  due: number
}

export type FolderOptions = {
  /** The sync root. */
  root: string
  /** Where bytes pass between this process and the daemon. */
  handoffDir: string
  cloud: CloudFiles
  /** Calls a method of the daemon's `app.provider`. */
  daemon<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  agreed: AgreedState
  /**
   * The volume's change journal, which says when each change made in the
   * folder while the provider was not running was made. Absent, the
   * missed-changes pass takes each as made when it began.
   */
  journal?: ChangeJournal
  /** How long a file's rename or delete waits before the daemon is told. Shortened by tests. */
  renameHoldMs?: number
}

/**
 * A program that saves by swapping files renames the original to a backup
 * name, then renames the new file to the original's. The second rename can
 * come after the first one's callback, and with nothing at the old path the
 * first reads as the user renaming the file. A program that deletes the
 * original and then moves the new file into place reads as a delete the same
 * way, so a file's delete waits as long.
 */
const RENAME_HOLD_MS = 2_000

/**
 * What a placeholder's identity holds, a line each: the item id, the content
 * version its bytes belong to, and for a file out of sync, its `signature`
 * when the daemon had those bytes and the library, by `anchorLibrary`, that
 * had them. A file whose version has not uploaded is made not in sync, the
 * mark Windows also gives one written to since, and the signature is what
 * tells the two apart after a restart.
 */
function parseIdentity(text: string): {
  id: string
  version: string
  sent: string
  library: string
} {
  const [id, version = '', sent = '', library = ''] = text.split('\n')
  return { id, version, sent, library }
}

/**
 * Whether the file at `path` holds the bytes `library` has of it, as its
 * identity names them. Out of sync, nothing else does, and with `library`
 * null, as at sign-out, which acts for no library, no file does.
 */
function heldBy(path: string, identity: string, library: string | null): boolean {
  const named = parseIdentity(identity)
  return library !== null && named.library === library && signature(path) === named.sent
}

function placeholder(
  item: ProviderItem,
  inSync = item.uploaded,
  sent = '',
  library = '',
): Placeholder {
  const directory = item.kind === 'dir'
  return {
    identity: [item.id, item.contentVersion, ...(inSync || !sent ? [] : [sent, library])].join(
      '\n',
    ),
    size: item.size,
    createdAt: item.createdAt,
    modifiedAt: item.modifiedAt,
    directory,
    inSync: directory || inSync,
  }
}

/**
 * What tells one state of a file's bytes from another without reading them.
 * A program that saves by replacing the file leaves a new reference number, even
 * where it keeps the size and the time.
 */
export function signature(path: string): string {
  const stat = statSync(path, { bigint: true })
  return `${stat.ino}:${stat.mtimeNs}:${stat.size}`
}

/**
 * The NTFS reference number of the file or folder at `path` and its creation
 * time in 100 ns ticks, as decimal strings, '' where they cannot be read.
 * Node reports the reference number on Windows as the inode number.
 */
function refAndBorn(path: string): { ref: string; born: string } {
  try {
    const stat = statSync(path, { bigint: true })
    return { ref: stat.ino.toString(), born: (stat.birthtimeNs / 100n).toString() }
  } catch {
    return { ref: '', born: '' }
  }
}

/**
 * A program's lock and temporary files, a browser's download in progress,
 * which takes its real name once it is whole, and the files Explorer keeps in
 * a folder for itself.
 */
function scratch(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    lower.startsWith('~$') ||
    ['.tmp', '.crdownload', '.part'].some((end) => lower.endsWith(end)) ||
    ['desktop.ini', 'thumbs.db'].includes(lower)
  )
}

/**
 * Whether `path` is inside the folder whose real path is `realRoot`, and not
 * reached through a junction or link made in it to somewhere else. Following
 * one would read, and delete, files that are not the library's, such as
 * another provider's placeholders. Windows names ignore case.
 */
function within(realRoot: string, path: string): boolean {
  let real: string
  try {
    real = realpathSync.native(path).toLowerCase()
  } catch {
    return false
  }
  const top = realRoot.toLowerCase()
  return real === top || real.startsWith(top + sep)
}

/** Whether `path` is there but its real path cannot be read, as for a folder this user cannot open. */
function unresolvable(path: string): boolean {
  try {
    realpathSync.native(path)
    return false
  } catch {
    return existsSync(path)
  }
}

/** An item's path is still taken, by another item or by a file made here, which a later change to the folder can free. */
class Occupied extends Error {}

/** Where an item is in the folder or the library, by the id of the folder holding it. */
type Place = { parentId: string | null; name: string }

/** How many items are handled between turns given to Explorer's reads and the daemon's questions. */
const TURN_EVERY = 200

/**
 * The record `teardown.ts` keeps in the folder while it takes the folder
 * down, which `prune` leaves where it is.
 */
export const TEARDOWN_RECORD = '.sia-storage-teardown'

/**
 * Removes what is left of an item the library no longer shows, `path` in the
 * sync root `root`, all of it by default. Answers `unsent`, leaving it, where
 * it holds bytes the daemon was never sent: a file that is no placeholder, a
 * placeholder saved to since, or a folder with either in it. A junction or
 * link to outside the root is left too. Answers `busy` where Windows refuses
 * to delete a library file or folder in it, and adds each such file to
 * `busy`, for the caller to delete later. A file whose bytes have not
 * uploaded and are held by `library`, which dropped the item, is removed. Any
 * other library never had them, and sign-out, which passes none, keeps them,
 * since the daemon's copy may not outlive the account. `progress` is called
 * for each file and folder it looks at.
 */
export function prune(
  cloud: CloudFiles,
  root: string,
  path = root,
  library: string | null = null,
  busy: string[] = [],
  progress: () => void = () => {},
): 'removed' | 'unsent' | 'busy' {
  const realRoot = realpathSync.native(root)
  // Windows answers EBUSY for a file a program has open, and EPERM for one
  // mapped into memory, one already being deleted and one this user may not
  // delete or read. None says how long the refusal lasts.
  const refused = (e: unknown): 'busy' => {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return 'busy'
    throw e
  }
  const attempt = (remove: () => void): 'removed' | 'unsent' | 'busy' => {
    try {
      remove()
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return 'removed'
      // A file a program made in the folder after it was listed.
      if (code === 'ENOTEMPTY') return 'unsent'
      return refused(e)
    }
    return 'removed'
  }
  const remove = (path: string): 'removed' | 'unsent' | 'busy' => {
    progress()
    let names: string[] | null
    try {
      // Gone since it was listed, as a lock file is when its program closes.
      if (!lstatSync(path, { throwIfNoEntry: false })) return 'removed'
      if (!within(realRoot, path)) return 'unsent'
      names = statSync(path).isDirectory() ? readdirSync(path) : null
    } catch (e) {
      return refused(e)
    }
    if (names) {
      const inside = names
        .filter((name) => path !== root || name !== TEARDOWN_RECORD)
        .map((name) => remove(join(path, name)))
      if (inside.includes('busy')) return 'busy'
      if (inside.includes('unsent')) return 'unsent'
      // Not removed with what is inside it, which would take a file a program
      // made after the listing above, one this check never saw.
      return attempt(() => rmdirSync(path))
    }
    const held = cloud.placeholder(path)
    const saved =
      held !== null &&
      cloud.attributes(path)?.hydrated === true &&
      !held.inSync &&
      !heldBy(path, held.identity, library)
    if (!held || saved) return 'unsent'
    const left = attempt(() => rmSync(path))
    if (left === 'busy') busy.push(path)
    return left
  }
  return remove(path)
}

/** Lets what waits on the event loop run: a callback from Windows, a frame from the daemon. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))

export function createFolder({
  root,
  handoffDir,
  cloud,
  daemon,
  agreed,
  journal,
  renameHoldMs = RENAME_HOLD_MS,
}: FolderOptions) {
  /**
   * The library of the last rebuild, by `anchorLibrary`, which the change
   * feed's pages come from too, and which each file stamped since names.
   * Null before the first. It stays through `detach`: a step that was part
   * way when the link closed still stamps an item of this library, and a
   * stamp naming none would read as a save once the file had its bytes.
   */
  let library: string | null = null
  /**
   * Whether the daemon that listed `library` still answers. False before the
   * first rebuild and from `detach` to the next, since the daemon answering
   * then can hold another library, as after a reset. Until then the folder
   * applies nothing from a library and sends nothing to one.
   */
  let linked = false
  /** Counts `detach` calls, so that a rebuild can tell the daemon it listed from changed under it. */
  let detached = 0
  const byId = new Map<string, Entry>()
  const byRel = new Map<string, Entry>()
  /** Files opened since `touchOpened` last told the daemon. */
  const opened = new Set<string>()
  /**
   * Items a page of the change feed or a rebuild listed that could not be
   * applied yet, by id, tried again with every later page. One is listed before the folder it
   * is in: the feed orders by when each item last changed, so a folder
   * renamed after a file was added to it comes after that file, and can be on
   * a later page. Another has a path that something else still has, which
   * `apply` throws `Occupied` for.
   */
  const early = new Map<string, ProviderItem>()
  /**
   * Gives what waits on the event loop its turn, once in every `TURN_EVERY`
   * calls. Called for each item a pass asks Windows or the file system
   * about, and for each step taken in turn. Nothing else in those waits, so
   * without it a large library would hold up every read past the minute
   * Windows gives one.
   */
  let paced = 0
  async function pace(): Promise<void> {
    if (++paced % TURN_EVERY === 0) await turn()
  }
  // Windows names ignore case.
  const key = (rel: string) => rel.toLowerCase()
  const abs = (rel: string) => join(root, rel)
  /**
   * Whether `path` is still in the folder. A folder indexed here can be
   * replaced by a junction to somewhere else, and a path through it would then
   * move or empty files that are not the library's.
   */
  const inside = (path: string) => within(realpathSync.native(root), path)

  /**
   * The entries inside each folder, at any depth, by the folder's path. What
   * is in a folder is then found without a look at every entry, which a
   * folder another device renamed would otherwise cost once for each of its
   * files. A path with no entry of its own, such as a folder made here, has
   * its set too.
   */
  const under = new Map<string, Set<Entry>>()

  /** The path of each folder above `rel`, nearest first. */
  function* above(rel: string): Generator<string> {
    for (let dir = dirname(rel); dir !== '.'; dir = dirname(dir)) yield key(dir)
  }

  /** Records where an entry is. */
  function place(entry: Entry): void {
    byRel.set(key(entry.rel), entry)
    for (const dir of above(entry.rel)) {
      const inside = under.get(dir)
      if (inside) inside.add(entry)
      else under.set(dir, new Set([entry]))
    }
  }

  /** Forgets where an entry is, before it moves or goes. */
  function unplace(entry: Entry): void {
    // Another entry can already be at the path this one left.
    if (byRel.get(key(entry.rel)) === entry) byRel.delete(key(entry.rel))
    for (const dir of above(entry.rel)) {
      const inside = under.get(dir)
      inside?.delete(entry)
      if (inside?.size === 0) under.delete(dir)
    }
  }

  function index(entry: Entry): void {
    // A file sent at a rebuild can be given the id of an entry found at a
    // program's backup copy, whose path then no longer names the item. The
    // copy is then examined as a backup, whichever of the two the scan met
    // first.
    const before = byId.get(entry.id)
    if (before && before !== entry) {
      unplace(before)
      examineSoon(before.rel)
    }
    byId.set(entry.id, entry)
    place(entry)
  }

  /** An entry, and for a folder the entries inside it, at any depth. */
  function withInside(entry: Entry): Entry[] {
    return entry.directory ? [entry, ...(under.get(key(entry.rel)) ?? [])] : [entry]
  }

  /** Records that an entry, and everything inside a folder, is now at `rel`. */
  function reindex(entry: Entry, rel: string): void {
    const from = entry.rel
    for (const moved of withInside(entry)) {
      unplace(moved)
      moved.rel = moved === entry ? rel : join(rel, moved.rel.slice(from.length + 1))
      place(moved)
    }
  }

  function relOf(item: ProviderItem): string | null {
    // A name is one step of a path here. One made on another system can hold
    // a separator or be `..`, which would put the item in another folder, or
    // outside this one.
    if (/[\\/]/.test(item.name) || item.name === '.' || item.name === '..') return null
    if (item.parentId === null) return item.name
    const parent = byId.get(item.parentId)
    // A folder the library dropped takes nothing new while it waits to be removed.
    return parent && !parent.dropped ? join(parent.rel, item.name) : null
  }

  /**
   * Records that the folder and the library agree on `entry`, holding
   * `entry.version`, at `place` or, without one, where its row has it. Called
   * only once both sides have it so, or as `pending` before the placeholder
   * of a new item is made, so a crash in between leaves a row that no rebuild
   * takes for a delete made here. It reads the reference number and creation
   * time at the entry's path as it writes, since a save by replacement leaves
   * a new file there. Where the path holds nothing, or another item's
   * placeholder, as when the file was renamed after the step that called this
   * found it, a row that has them keeps the ones it had, and the next start
   * compares the file by those. A file sent as new can still hold the
   * placeholder of the item it was, and its new row takes its numbers.
   *
   * With `renamed`, written once the daemon took a rename, a plain file at the
   * path leaves the row's numbers too. The file can have been renamed on and
   * another made at its name during the call, and a rename keeps a file's
   * numbers. A save by replacement in that time writes its own when its
   * callback is handled.
   */
  function agree(
    entry: Entry,
    place?: Place,
    state: Row['state'] = 'placed',
    renamed = false,
  ): void {
    const row = agreed.get(entry.id)
    const at = place ?? row
    if (!at) return
    const path = abs(entry.rel)
    const read = refAndBorn(path)
    const held = cloud.placeholder(path)
    const other =
      (held === null ? renamed : parseIdentity(held.identity).id !== entry.id) && row?.ref
    agreed.write({
      id: entry.id,
      parentId: at.parentId,
      name: at.name,
      directory: entry.directory,
      version: entry.directory ? '' : entry.version,
      ...(read.ref && !other ? read : { ref: row?.ref ?? '', born: row?.born ?? '' }),
      state,
    })
  }

  /**
   * Makes the plain file or folder at `rel` the placeholder of `row`'s item
   * again, where the item has none in the folder: one put back from the
   * Recycle Bin, which strips the placeholder and keeps the reference number
   * the row records. A file is out of sync naming no signature, so its bytes
   * are compared with the version once it is the item's again.
   */
  function reclaim(row: Row, rel: string): boolean {
    const path = abs(rel)
    if (byId.has(row.id) || byRel.has(key(rel)) || cloud.placeholder(path)) return false
    const stat = statSync(path, { throwIfNoEntry: false })
    if (!stat || !inside(path) || stat.isDirectory() !== row.directory) return false
    if (!row.directory && !cloud.attributes(path)?.hydrated) return false
    // Thrown out of a start, a refusal would end it before the library's
    // list is applied, at every try, and the file stays plain for the scan.
    try {
      return cloud.convert(path, [row.id, row.version].join('\n'), row.directory)
    } catch (e) {
      logger.error('folder', 'reclaim_failed', { id: row.id, error: e as Error })
      return false
    }
  }

  /** The id of the folder holding `rel`, sending the daemon a folder it has not heard of. */
  async function parentId(rel: string): Promise<string | null> {
    const parent = dirname(rel)
    if (parent === '.') return null
    if (!byRel.has(key(parent))) await examine(parent)
    const entry = byRel.get(key(parent))
    if (!entry) throw new Error('The folder holding the file is not in the library')
    if (entry.dropped) await revive(entry)
    return entry.id
  }

  /** Makes a folder the library dropped a library folder again, for a file made or saved in it. */
  async function revive(entry: Entry): Promise<void> {
    const item = await daemon<ProviderItem>(
      'create',
      await parentId(entry.rel),
      basename(entry.rel),
      'dir',
    )
    byId.delete(entry.id)
    agreed.drop(entry.id)
    entry.id = item.id
    entry.dropped = undefined
    byId.set(item.id, entry)
    cloud.update(abs(entry.rel), placeholder(item))
    agree(entry, item)
    logger.info('folder', 'added', { id: item.id })
  }

  function forget(entry: Entry): void {
    for (const gone of withInside(entry)) {
      byId.delete(gone.id)
      unplace(gone)
    }
  }

  /**
   * Runs `send` with a copy of the file in the handoff folder. The daemon
   * takes the copy when it accepts the bytes, and one it did not take is
   * removed. The copy runs off this thread, which serves Explorer's reads of
   * other files meanwhile.
   */
  async function staged<T>(path: string, send: (copy: string) => Promise<T>): Promise<T> {
    // A path the folder indexed can lead through a junction made since, and
    // its bytes are not the library's.
    if (!inside(path)) throw new Error('The file is reached through a link to outside the folder')
    const copy = join(handoffDir, crypto.randomUUID())
    await copyFile(path, copy)
    try {
      return await send(copy)
    } finally {
      rmSync(copy, { force: true })
    }
  }

  /**
   * Tells the daemon the folder took or dropped a file, as the macOS extension
   * does, and its next read asks for the files the folder holds. One that
   * fails is made up for by the read that follows each connect.
   */
  function changed(): void {
    daemon('mountChanged').catch((e) => logger.error('folder', 'hint_failed', { error: e }))
  }

  /**
   * Whether the file holds bytes the daemon has not been sent. Windows marks
   * a file written to as not in sync, so one out of sync is a save unless its
   * identity names this state of it as the daemon's. The mark is read before
   * the signature, so a save between the two changes the signature, and
   * `replace` has Windows verify the mark, which refuses a save after both.
   */
  function unsent(entry: Entry): boolean {
    const path = abs(entry.rel)
    const held = cloud.placeholder(path)
    if (cloud.attributes(path)?.hydrated !== true) return false
    if (!held?.inSync) return !heldBy(path, held?.identity ?? '', library)
    return signature(path) !== entry.sent
  }

  /**
   * Makes the folder at `there` the library's new folder `item`. The library
   * knows a folder by its path, so one renamed on another device to another
   * case of its name, or away and back, arrives as a new folder with the old
   * one dropped. Windows has both at one path, and removing the old one would
   * take the bytes and pins of the files in it.
   */
  function adopt(there: Entry, item: ProviderItem, rel: string): void {
    if (!inside(abs(there.rel))) {
      throw new Error('The library renamed a folder replaced by a link to outside')
    }
    cloud.update(abs(there.rel), placeholder(item))
    there.dropped = undefined
    if (there.rel !== rel) {
      try {
        renameSync(abs(there.rel), abs(rel))
        reindex(there, rel)
      } catch (e) {
        // Windows refuses to rename a folder while a program holds a file in
        // it open. The two names are one path, so the folder keeps the old
        // case until the next rebuild, and what is in it stays.
        const code = (e as NodeJS.ErrnoException).code
        if (code !== 'EBUSY' && code !== 'EPERM') throw e
      }
    }
    byId.delete(there.id)
    agreed.drop(there.id)
    there.id = item.id
    byId.set(item.id, there)
    // A folder Windows would not rename keeps the case of the name it had,
    // which the library's then reads as a change to apply again.
    agree(there, { parentId: item.parentId, name: basename(there.rel) })
  }

  /**
   * The `signature` of the file `item` was just made a placeholder of. For a
   * version that has not uploaded it goes into the identity too, where
   * `load` finds it after a restart. Without it there, the file would read as saved
   * here once its bytes arrive, and never take another version.
   */
  function stamp(path: string, item: ProviderItem): string {
    const sent = signature(path)
    // Where Windows cannot open the new file for the update, `match` writes
    // it again when the library next names the item, while it has no bytes.
    if (item.kind !== 'dir' && !item.uploaded) {
      cloud.update(path, placeholder(item, false, sent, library ?? ''))
    }
    return sent
  }

  /**
   * Makes the folder match one item of the library. Answers the folder a
   * moved item left, which can be one the library dropped that stayed for it,
   * for the caller to try again with `retire`. The caller does that once the
   * file has its version, since `retire` gives up its turn part way and
   * `answer` would then list the file as holding a version it does not have
   * yet.
   */
  async function apply(item: ProviderItem): Promise<string | void> {
    const rel = relOf(item)
    if (rel === null) return
    const entry = byId.get(item.id)
    // A file deleted here, whose trash is queued. The item waits on its entry,
    // which `settle` applies it to if the delete is undone in that time.
    const deleted = entry ? undefined : queue.find((change) => change.entry.id === item.id)
    if (deleted) {
      deleted.entry.newer = item
      return
    }
    if (!entry) {
      if (!inside(dirname(abs(rel)))) {
        throw new Error('The library put a file behind a link to outside the folder')
      }
      const made = {
        id: item.id,
        rel,
        directory: item.kind === 'dir',
        version: item.contentVersion,
        sent: '',
      }
      // Not where something holds the path, where no placeholder is made and
      // a placed row the item has, as of a file whose put failed, stays
      // compared at the next start.
      if (!existsSync(abs(rel))) agree(made, item, 'pending')
      if (!cloud.create(abs(rel), placeholder(item))) {
        const there = byRel.get(key(rel))
        if (item.kind === 'dir' && there?.directory && there.dropped) return adopt(there, item, rel)
        // An item that has yet to leave the path, or a file made here that
        // has not been sent yet or is not one that is sent.
        throw new Occupied('Something is still at the path of a new item')
      }
      // Before the stamp, which can throw: a placeholder with no entry would
      // read as a file made here, and never be served.
      index(made)
      made.sent = stamp(abs(rel), item)
      agree(made, item)
      return
    }
    // The library has the item again.
    entry.dropped = undefined
    let vacated: string | undefined
    // A rename made here and not sent yet wins over the name it replaces.
    if (entry.rel !== rel && !queued(entry)) {
      const from = entry.rel
      const there = byRel.get(key(rel))
      const own = parseIdentity(cloud.placeholder(abs(rel))?.identity ?? '').id === entry.id
      // The item's placeholder can be at the library's path already, with
      // the entry found at a copy of it that a program left behind.
      if (there || !own) {
        // Renaming over a file would delete it, and it may never have been sent.
        if (there ? there !== entry : existsSync(abs(rel))) {
          throw new Occupied('A file is already where the library moved this one')
        }
        if (!inside(abs(entry.rel)) || !inside(dirname(abs(rel)))) {
          throw new Error('The library moved a file through a link to outside the folder')
        }
        try {
          renameSync(abs(entry.rel), abs(rel))
        } catch (e) {
          // A program holding the file open without sharing its delete blocks
          // the move, and its close applies the item again. A folder's is
          // thrown, since no close names a folder.
          const code = (e as NodeJS.ErrnoException).code
          if (entry.directory || (code !== 'EBUSY' && code !== 'EPERM')) throw e
          entry.newer = item
          return
        }
      } else {
        // The copy's identity and signature are not this file's.
        const held = cloud.placeholder(abs(rel))
        const { version, sent } = parseIdentity(held?.identity ?? '')
        entry.version = version
        entry.sent = held?.inSync ? signature(abs(rel)) : sent
      }
      reindex(entry, rel)
      vacated = dirname(from)
    }
    if (!entry.directory) await match(entry, item)
    // Not while a rename made here waits to be sent, or a move waits for a
    // program to close the file, since the folder has another place then.
    if (entry.rel === rel) agree(entry, item)
    return vacated
  }

  /** Gives a file the item's version, or the in-sync mark that version's upload calls for. */
  async function match(entry: Entry, item: ProviderItem): Promise<void> {
    if (entry.version !== item.contentVersion) return replace(entry, item)
    // A version waiting for the file to close is out of date once the library
    // is back at the one the file holds.
    entry.newer = undefined
    const path = abs(entry.rel)
    if (!inside(path)) return
    // Taken before `unsent` looks, so that a save made after it looked fails
    // the mark below. Taking a USN opens the file and writes to the change
    // journal, and this runs for every file a rebuild or a change page lists,
    // so it is taken only for a file the mark below can be made for.
    const marking = item.uploaded && cloud.placeholder(path)?.inSync === false
    const usn = marking ? cloud.usn(path) : null
    if (unsent(entry)) return
    const held = cloud.placeholder(path)
    if (!held) return
    if (item.uploaded) {
      // A file out of sync now that was in sync when `marking` was read was
      // saved to since, and that save's own change sends it.
      if (!marking || held.inSync) return
      // The version uploaded, and the file is as the daemon had it.
      const { outcome } = await markUnlessSaved(
        entry.id,
        path,
        item.contentVersion,
        { usn, sent: parseIdentity(held.identity).sent },
        (usn, sent) => {
          if (!cloud.update(path, placeholder(item), false, false, usn)) return false
          // A file with no bytes holds no save, whatever its identity names.
          entry.sent = cloud.attributes(path)?.hydrated ? sent : signature(path)
          return true
        },
      )
      // A save since `unsent` looked would now count as the library's bytes.
      if (outcome === 'marked' && unsent(entry)) cloud.update(path, placeholder(item, false))
      // Named with no signature, a save that kept its signature still reads
      // as one, and is sent when the watch or the program's close next
      // examines the file.
      if (outcome === 'saved') cloud.update(path, placeholder(item, false))
      // The file's next change tries the mark again.
      if (outcome === 'refused') entry.newer = item
      return
    }
    // The version is not on the indexer in use, as after a change of indexer.
    // Windows frees the bytes of a file in sync, and these can be the only
    // copy on this PC. A save since `unsent` looked has another signature
    // than the one written here, and so still reads as a save.
    if (held.inSync) cloud.update(path, placeholder(item, false, entry.sent, library ?? ''))
    // A file with no bytes holds no save, so it takes this library's stamp:
    // one Windows refused when the placeholder was made, and one another
    // library wrote, as before a reset.
    else if (
      !cloud.attributes(path)?.hydrated &&
      parseIdentity(held.identity).library !== library
    ) {
      entry.sent = stamp(path, item)
    }
  }

  /**
   * Applies a batch, which names its items in no order. An item that cannot
   * be applied is tried again after the rest, since its folder can come later
   * in the batch, and so can the item that has to leave the path it moves to.
   * Answers the items `apply` threw `Occupied` for. One of those that is in
   * `known` is being tried again, and is not logged.
   */
  async function applyAll(
    items: ProviderItem[],
    known: ReadonlySet<string> = new Set(),
  ): Promise<ProviderItem[]> {
    let waiting = items
    for (;;) {
      const failed = new Map<ProviderItem, unknown>()
      const vacated = new Set<string>()
      for (const item of waiting) {
        await pace()
        if (relOf(item) === null) failed.set(item, null)
        else {
          const left = await apply(item).catch((e) => void failed.set(item, e))
          if (left) vacated.add(left)
        }
      }
      // Once for all the items that left a dropped folder, and before the
      // next try, which can be of an item that waits for that folder's path.
      await retire(vacated)
      if (failed.size < waiting.length && failed.size > 0) {
        waiting = [...failed.keys()]
        continue
      }
      for (const [item, error] of failed) {
        if (error && !(error instanceof Occupied && known.has(item.id))) {
          logger.error('folder', 'apply_failed', { id: item.id, error })
        }
      }
      return [...failed].flatMap(([item, error]) => (error instanceof Occupied ? item : []))
    }
  }

  /**
   * Turns the file into a placeholder of another device's version, with no
   * bytes, so the next read fetches the new ones.
   */
  async function replace(entry: Entry, item: ProviderItem): Promise<void> {
    const path = abs(entry.rel)
    // Taken before `held` is read and `unsent` looks, so that a save made
    // after they did fails the mark below. Only a file out of sync is marked,
    // so one in sync takes none. A save to it made before `held` is read
    // reads as unsent, and one made after fails the `verify` of the update
    // that drops its bytes.
    const usn = cloud.placeholder(path)?.inSync === false ? cloud.usn(path) : null
    const held = cloud.placeholder(path)
    // A save made here goes to the daemon first, which orders the two
    // versions and answers with the one the file should hold.
    if (unsent(entry)) {
      if (!waitsForStart(entry.rel)) return save(entry)
      entry.newer = item
      return
    }
    if (!inside(path)) return
    const before = cloud.attributes(path)
    if (!before || !held) return
    // Kept where the update throws, so that the file's close tries again.
    entry.newer = item
    /** The file as it is now, for where it does not take the version. */
    const asItWas = { ...placeholder(item), identity: held.identity, inSync: false }
    // Windows drops the bytes of a file only while it is in sync, so one that
    // is out of sync is marked in sync first. The update then has Windows
    // verify the mark, and so refuses a save made since for this file as for
    // any other.
    const { outcome } = held.inSync
      ? { outcome: 'in sync' }
      : await markUnlessSaved(entry.id, path, entry.version, { usn, sent: '' }, (usn) =>
          cloud.update(
            path,
            { ...placeholder(item), identity: [entry.id, entry.version].join('\n'), inSync: true },
            false,
            false,
            usn,
          ),
        )
    const marked = outcome === 'marked'
    // Named with no signature, a save that kept its signature still reads as
    // one. The watch or the program's close examines the file next, and that
    // sends the save before the version is tried again.
    if (outcome === 'saved') {
      cloud.update(path, { ...asItWas, identity: [entry.id, entry.version].join('\n') })
      return
    }
    // The version waits in `newer` for the file's next change.
    if (outcome === 'refused') return
    // Where Windows gave no USN, a save made after `unsent` looked and before
    // that mark left the file out of sync, as it already was, and shows only
    // in its signature.
    if (marked && before.hydrated && !heldBy(path, held.identity, library)) {
      cloud.update(path, asItWas)
      return
    }
    // The system refuses to drop a pinned file's bytes.
    if (before.pinned) cloud.pin(path, false)
    let updated = false
    try {
      updated = cloud.update(path, placeholder(item), true, true)
    } finally {
      // The file is now eligible for Free up space, which the user did not ask for.
      if (before.pinned && !cloud.pin(path, true))
        logger.warn('folder', 'repin_failed', { id: entry.id })
      // Out of sync again as it was, or Windows could free bytes that may be
      // the only copy on this PC.
      if (marked && !updated) cloud.update(path, asItWas)
    }
    // A program has the file open, or saved to it. Its close tries again.
    entry.newer = updated ? undefined : item
    if (!updated) return
    entry.version = item.contentVersion
    entry.sent = stamp(path, item)
    // A save the daemon answered as stale comes here with no `apply` after it.
    agree(entry)
    if (before.hydrated) changed()
    if (before.pinned) cloud.hydrate(path)
  }

  /** Sends the file's bytes to the daemon as a new version. */
  async function save(entry: Entry): Promise<void> {
    const path = abs(entry.rel)
    // A file whose bytes left the PC before its turn holds nothing to send,
    // and copying it would have Windows fetch them back from the daemon.
    if (!cloud.attributes(path)?.hydrated) return
    // Sent nowhere while the link is closed: the daemon answering can hold
    // another library, and the next rebuild's scan sends what is left out of sync.
    if (!linked || waitsForStart(entry.rel)) return
    // Taken before the signature, so that a save made after it fails `mark`.
    const usn = cloud.usn(path)
    const sent = signature(path)
    const item = await staged(path, (copy) =>
      daemon<ProviderWriteResult>('write', entry.id, copy, entry.version),
    )
    // The bytes are the version the file started from, unedited, and another
    // device's version replaced it since, as when the daemon asks for a file
    // back. The daemon keeps the newer one, and the file takes it.
    if (item.stale) return behind(entry, item, usn, sent)
    entry.version = item.contentVersion
    entry.newer = undefined
    entry.sent = sent
    await mark(entry, item, sent, usn)
    agree(entry)
    logger.info('folder', 'saved', { id: entry.id })
  }

  /**
   * Has the file take `item`, the current version, where the daemon has the
   * bytes the file held when `usn` and `sent` were taken as the past version
   * `entry.version` names.
   */
  async function behind(entry: Entry, item: ProviderItem, usn: bigint | null, sent: string) {
    const path = abs(entry.rel)
    entry.sent = sent
    // The daemon has these bytes, as a past version, which may not have
    // uploaded. Out of sync with that named, the file keeps them until
    // `replace` gives it the newer version, and is not taken for a save to
    // send again. A file a program saved by replacing it is a plain one,
    // which takes no version until it is the item's placeholder again. One
    // written to since is the next save.
    if (cloud.placeholder(path) && signature(path) !== sent) return replace(entry, item)
    const name = (usn: bigint | null, sent: string) => {
      const identity = [entry.id, entry.version, sent, library ?? ''].join('\n')
      return cloud.placeholder(path)
        ? cloud.update(path, { ...placeholder(item), identity, inSync: false }, false, false, usn)
        : cloud.convert(path, identity, false, usn)
    }
    // A save that kept the signature moved the USN, and named as the
    // daemon's bytes it would be dropped for the newer version.
    const { outcome } = await markUnlessSaved(entry.id, path, entry.version, { usn, sent }, name)
    if (outcome === 'marked') return replace(entry, item)
    // Named with no signature, a save that kept its signature still reads
    // as one. A plain file reads as one already.
    if (outcome === 'saved' && cloud.placeholder(path)) {
      cloud.update(path, {
        ...placeholder(item),
        identity: [entry.id, entry.version].join('\n'),
        inSync: false,
      })
    }
    // The watch or the program's close examines the file next, and
    // `replace` sends it again before it tries the version. The daemon's
    // answer then takes the save, or names the bytes once more.
    entry.newer = item
  }

  /**
   * Makes the entry's file the item's placeholder. `sent` is the file's
   * signature when its bytes were read for the daemon, and `usn` its USN
   * taken before that. A file written to since, its signature kept or not, is
   * left out of sync naming no signature, and that write is the next save,
   * sent when the watch or the program's close examines the file.
   */
  async function mark(entry: Entry, item: ProviderItem, sent: string, usn: bigint | null) {
    const path = abs(entry.rel)
    // A file a program saved by replacing it is a plain one.
    const put = (next: Placeholder, usn?: bigint | null) =>
      cloud.placeholder(path)
        ? cloud.update(path, next, false, false, usn)
        : cloud.convert(path, next.identity, next.inSync, usn)
    const { outcome } = await markUnlessSaved(
      entry.id,
      path,
      item.contentVersion,
      { usn, sent },
      (usn, sent) =>
        put(placeholder(item, item.uploaded && signature(path) === sent, sent, library ?? ''), usn),
      // Out of sync, naming bytes the daemon has, so that they are not sent again.
      (usn, sent) => put(placeholder(item, false, sent, library ?? ''), usn),
    )
    if (outcome === 'saved') put(placeholder(item, false))
    // The file's next change tries the mark again, as in `match`.
    if (outcome === 'refused') entry.newer = item
  }

  /**
   * Whether the file holds the bytes of `version`, which as a content
   * version is the daemon's hash of them, `sha256:<hex>`, and how many bytes
   * were read to tell. A version in any other form never matches, so the
   * bytes count as changed and are sent. A file whose bytes are not all on
   * disk holds no save, and reading it would have Windows fetch them through
   * this process, so it counts as holding them.
   */
  async function holds(path: string, version: string): Promise<{ same: boolean; read: number }> {
    const attributes = cloud.attributes(path)
    if (!attributes) return { same: false, read: 0 }
    if (!attributes.hydrated) return { same: true, read: 0 }
    const { hash, read } = await hashOf(path)
    return { same: version === hash, read }
  }

  /** The content version of the bytes in the file at `path`, and how many were read. */
  async function hashOf(path: string): Promise<{ hash: string; read: number }> {
    const hash = createHash('sha256')
    let read = 0
    for await (const chunk of createReadStream(path)) {
      hash.update(chunk)
      read += chunk.length
    }
    return { hash: `sha256:${hash.digest('hex')}`, read }
  }

  /**
   * Runs `mark`, an update of the file's placeholder that `usn` guards, with
   * the USN and signature taken before the file's bytes were last checked.
   * The update is not made for a file whose USN moved since, which a save
   * does, and so do a program closing a file it changed, a pin and Free up
   * space. So after each refusal a new USN and signature are taken and the
   * file's bytes compared with `version`, and while they match the mark is
   * tried again with those. Answers `saved` once they no longer match, which
   * the caller leaves to be sent. After `MARK_TRIES` refusals with the bytes
   * unchanged it runs `leave`, the caller's write for a file not marked,
   * guarded by the USN taken before the last comparison, and answers `saved`
   * where that USN moved too, since a save made after the comparison would
   * otherwise be named as the daemon's bytes. Otherwise it answers `refused`.
   * Each answer comes with the signature last taken. The comparison reads the
   * whole file while every other step of the folder waits, so each one is
   * logged with its size and time.
   */
  async function markUnlessSaved(
    id: string,
    path: string,
    version: string,
    first: { usn: bigint | null; sent: string },
    mark: (usn: bigint | null, sent: string) => boolean,
    leave?: (usn: bigint | null, sent: string) => boolean,
  ): Promise<{ outcome: 'marked' | 'saved' | 'refused'; sent: string }> {
    let { usn, sent } = first
    for (let tries = 1; !mark(usn, sent); tries++) {
      usn = cloud.usn(path)
      sent = signature(path)
      const started = performance.now()
      const { same, read } = await holds(path, version)
      logger.info('folder', 'usn_moved', {
        id,
        outcome: same ? 'unchanged' : 'saved',
        bytes: read,
        ms: Math.round(performance.now() - started),
      })
      if (!same) return { outcome: 'saved', sent }
      if (tries === MARK_TRIES) {
        logger.warn('folder', 'mark_refused', { id, tries })
        if (leave && !leave(usn, sent)) return { outcome: 'saved', sent }
        return { outcome: 'refused', sent }
      }
    }
    return { outcome: 'marked', sent }
  }

  /** Sends a file or folder made in the folder to the daemon. */
  async function add(rel: string, directory: boolean): Promise<void> {
    // As for `save`.
    if (!linked || waitsForStart(rel)) return
    const path = abs(rel)
    // After what is queued, before anything claims a name, its folder too.
    // The daemon takes a new file at a name it still has a renamed or deleted
    // file at for a new version of that file.
    await drain(true)
    // Sent while it waited, as a save swapped in or as the folder a rename
    // into it needed.
    if (byRel.has(key(rel))) return
    const parent = await parentId(rel)
    // Sending the folder first examines what is in it, this file too.
    if (byRel.has(key(rel))) return
    // As in `save`. A folder holds no bytes to compare, and its mark is not
    // checked.
    const usn = directory ? null : cloud.usn(path)
    const sent = signature(path)
    const create = (...file: string[]) =>
      daemon<ProviderItem>('create', parent, basename(rel), directory ? 'dir' : 'file', ...file)
    const item = directory ? await create() : await staged(path, create)
    const entry = { id: item.id, rel, directory, version: item.contentVersion, sent }
    // Indexed before anything else can fail, or the item would stay in the
    // library with no entry, and the next change would bring the file back.
    index(entry)
    agree(entry, item)
    logger.info('folder', 'added', { id: item.id })
    // Deleted while the daemon was taking it.
    if (cloud.attributes(path) === null && !existsSync(path)) return trash(entry)
    await mark(entry, item, sent, usn)
  }

  /** Tells the daemon a file or folder was deleted here or moved out of the folder. */
  async function trash(entry: Entry): Promise<void> {
    if (entry.directory) {
      // Windows deletes what is in a folder deleted outright one by one just
      // before the folder. Those deletes still held are the folder's, and the
      // daemon trashes the folder with every file it still has in it as one
      // trash entry. A file moved in whose move is still held is at the path
      // the move left once the changes queued before it are sent, so its
      // delete is sent on its own.
      const inside = (rel: string) => key(rel).startsWith(key(entry.rel) + sep)
      const taken = queue.filter(
        (change) => change.gone && inside(change.rel) && inside(change.to ?? change.rel),
      )
      queue = queue.filter((change) => !taken.includes(change))
      // After what is queued, one moved out of the folder a moment ago among it.
      await drain(true)
      const gone = [...withInside(entry), ...taken.map((change) => change.entry)]
      forget(entry)
      await daemon('trash', entry.id).catch((e) => {
        refusedChange()
        throw e
      })
      for (const inside of gone) agreed.markDeleted(inside.id)
      return logger.info('folder', 'trashed', { id: entry.id })
    }
    forget(entry)
    const renamed = queue.filter((change) => change.entry === entry).at(-1)
    // A program can save by deleting the original before it moves the new
    // file into place, so a file's trash waits as a rename does, and a file
    // at its path in that time is a save of it.
    if (!renamed) return enqueue(entry, entry.rel)
    // A backup the program deletes once it has swapped the new file in. The
    // delete takes the place of the file's last rename, and goes only if
    // nothing takes the file's.
    renamed.gone = true
  }

  /**
   * Acts on what has happened to an entry's file. Applies the item that
   * waited for a program to close it, sends a save, fetches a file pinned in
   * Explorer, and frees one Explorer asked to free.
   */
  async function settle(entry: Entry): Promise<void> {
    const path = abs(entry.rel)
    const attributes = cloud.attributes(path)
    if (!attributes || entry.directory || entry.dropped || !inside(path)) return
    if (entry.newer) {
      // A version from a daemon whose link closed waits for the next rebuild,
      // which lists the current library's.
      if (!linked) return
      const item = entry.newer
      // Its path can have been taken while it waited, and it then waits with
      // the other items a later page tries again.
      const left = await apply(item).catch((e) => {
        // A later item for the same file, already waiting there, stays.
        if (!(e instanceof Occupied)) throw e
        if (!early.has(item.id)) early.set(item.id, item)
      })
      if (left) await retire([left])
      // `match` leaves a save to the examine of the file, which this is, and
      // one waiting for the item it applied is sent now that it has been.
      if (!entry.newer && unsent(entry)) await save(entry)
    } else if (unsent(entry)) await save(entry)
    else if (attributes.pinned && !attributes.hydrated) cloud.hydrate(path)
    // Free up space in Explorer marks the file unpinned and leaves removing
    // its bytes to the provider. Windows refuses it for a file out of sync,
    // which is every one whose bytes have not uploaded.
    else if (attributes.unpinned && attributes.hydrated && cloud.dehydrate(path) === 'done') {
      changed()
    }
  }

  /** Acts on whatever is at a path that changed. `rel` is under the root. */
  async function examine(rel: string): Promise<void> {
    // As for `save`: the next rebuild's scan examines every path.
    if (!linked || waitsForStart(rel)) return
    // Only while nothing else is at the path: an item's file moved there is acted on at once.
    if (holding.has(key(rel)) && !byRel.has(key(rel))) return
    const path = abs(rel)
    const entry = byRel.get(key(rel))
    const attributes = cloud.attributes(path)
    // Windows cannot name every path the file system holds, and its word
    // alone that nothing is there would trash the item on every device.
    const there = attributes !== null || existsSync(path)
    // What stays of an item the library dropped is not a change made here.
    // A change to it can be what lets it go, or a save that makes it a new file.
    if (entry?.dropped) return retireSoon(rel)
    // An entry with no file was deleted or moved out of the folder. A
    // delete's callback and the watch lead here, and the callback for a move
    // out of the folder trashes the item itself.
    if (entry) return there ? settle(entry) : trash(entry)
    // A program's own file can be all that kept a folder the library
    // dropped, and Windows makes no callback for one deleted.
    if (!there) return retireSoon(dirname(rel))
    if (!attributes) return
    // A junction or link made in the folder to somewhere else. Sending it
    // would add a library folder for it and upload what it points at.
    if (!within(realpathSync.native(root), path)) return
    let held = unhold(rel) ?? cloud.placeholder(path)
    // A file put back from the Recycle Bin is known by its reference number:
    // by its deleted row where its delete was sent, and by its row where the
    // delete is still on hold.
    const ref = held ? '' : refAndBorn(path).ref
    const back =
      agreed.deleted(ref) ??
      queue
        .map((change) => (change.gone ? agreed.get(change.entry.id) : undefined))
        .find((row) => row?.ref === ref)
    // Not a folder, which is sent as a new folder below either way, and made
    // the placeholder of a folder the library no longer has it would be
    // removed at the next rebuild if that send failed.
    if (ref && back && !back.directory && reclaim(back, rel)) held = cloud.placeholder(path)
    if (held) {
      const { id } = parseIdentity(held.identity)
      const deleted = queue.find((change) => change.gone && change.entry.id === id)
      // A file deleted here is back where it was before the daemon was told,
      // as when the delete is undone in Explorer.
      if (deleted && key(deleted.entry.rel) === key(rel)) {
        index(deleted.entry)
        // A rename the delete took the place of is still to be sent.
        if (deleted.to) deleted.gone = false
        else queue = queue.filter((change) => change !== deleted)
        return settle(deleted.entry)
      }
      const owner = byId.get(id)
      // A backup of a swap save `holdBackup` did not mark, as one made while
      // the provider was not running, has the item's identity, while the
      // item's own placeholder is at its path. Its bytes are no version the
      // library shows, so it is a new file.
      const backup =
        owner !== undefined &&
        !queued(owner) &&
        !owner.directory &&
        key(owner.rel) !== key(rel) &&
        attributes.hydrated &&
        parseIdentity(cloud.placeholder(abs(owner.rel))?.identity ?? '').id === id
      // Otherwise an entry's placeholder at a path the entry is not at was
      // renamed, and its callback has not been handled yet.
      if (owner && !backup) return
      // Any other placeholder with no entry is a file `remove` kept, or a
      // file or folder put back here from outside the folder after its
      // delete was sent, as from the Recycle Bin. A file put back is taken
      // back out of the library's trash by the version its bytes belong to.
      // A folder is not, since the trash holds files and no folders. It is
      // sent as a new folder, and each file in it is taken out of the trash
      // as it is examined.
      const { version, sent } = parseIdentity(held.identity)
      // A backup `holdBackup` marked names no item to take out of the trash.
      const putBack = id !== '' && !owner && !kept.has(id) && parseDirectoryProviderId(id) === null
      // After what is queued, as for `add`: a queued delete or rename can be
      // what frees the name the file comes back under.
      if (putBack) await drain(true)
      if (putBack && byRel.has(key(rel))) return
      const restored = putBack ? await daemon<ProviderItem | null>('restore', id, version) : null
      if (restored) {
        const entry: Entry = { id, rel, directory: false, version, sent }
        if (held.inSync) entry.sent = signature(path)
        index(entry)
        // The library puts it back where it was deleted from, and where it
        // was put back here is the user's choice. Its row names that place
        // before the rename is sent. The place it was deleted from can be a
        // folder the library made again, which has no row, and a row there
        // would not be compared, so a stop before the rename would leave a
        // later delete or move of the file unsent. As for a rename the
        // daemon refuses, the library then keeps the restore.
        const parent = await parentId(rel)
        agree(entry, { parentId: parent, name: basename(rel) })
        if (restored.parentId !== parent || restored.name !== basename(rel)) {
          await rename(entry, rel)
        }
        // Another device's version, taken while the file was deleted here.
        if (restored.contentVersion !== version) entry.newer = restored
        await settle(entry)
        // The daemon dropped its record of the copy here when the file was trashed.
        if (cloud.attributes(path)?.hydrated) changed()
        return
      }
      // Sent as a new file below where no trash holds the version.
      if (agreed.get(id)?.state === 'deleted') agreed.drop(id)
      // The rest, a backup among them, are new files and folders. That
      // includes a file whose version is no longer in the library's trash.
      // One with no bytes has nothing to send or to read.
      if (!owner && !attributes.hydrated) return void prune(cloud, root, path, library)
    }
    const directory = statSync(path).isDirectory()
    if (!directory && scratch(basename(rel))) return
    const swapped = swapFor(rel)
    if (swapped) return swappedIn(swapped, rel)
    await add(rel, directory)
    if (!directory) return
    // A folder moved in from elsewhere arrives as one change.
    for (const name of readdirSync(path)) {
      // One that fails does not keep the rest from being sent. No other
      // change names them.
      await examine(join(rel, name)).catch((e) =>
        logger.error('folder', 'examine_failed', {
          id: byRel.get(key(join(rel, name)))?.id,
          error: e,
        }),
      )
    }
  }

  /** Examines `rel` in a step of its own. */
  function examineSoon(rel: string): void {
    inTurn(() => tried(rel)).catch((e) =>
      logger.error('folder', 'examine_failed', { id: byRel.get(key(rel))?.id, error: e }),
    )
  }

  /** Every readable path in the folder, a folder before what is in it. */
  function* walk(
    dir = '',
    realRoot = realpathSync.native(root),
    unreadable: string[] = [],
  ): Generator<{ rel: string; directory: boolean; stat: BigIntStats }> {
    let names: string[]
    try {
      names = readdirSync(abs(dir))
    } catch (e) {
      // A folder deleted since it was listed, or one this user cannot read.
      logger.error('folder', 'unreadable', { error: e as Error })
      unreadable.push(dir)
      return
    }
    for (const name of names) {
      const rel = join(dir, name)
      if (!within(realRoot, abs(rel))) {
        if (unresolvable(abs(rel))) unreadable.push(rel)
        continue
      }
      let stat: BigIntStats
      try {
        // Not the listing's own file types, which call a placeholder folder a link.
        stat = statSync(abs(rel), { bigint: true })
      } catch (e) {
        // A path deleted since it was listed, for one. Skipped, or it would end every pass.
        logger.error('folder', 'unreadable', { error: e as Error })
        unreadable.push(rel)
        continue
      }
      const directory = stat.isDirectory()
      yield { rel, directory, stat }
      // The caller may have removed the folder it was just handed.
      if (directory && existsSync(abs(rel))) yield* walk(rel, realRoot, unreadable)
    }
  }

  /** The changed paths whose dropped folder is to be tried again, and the step that will. */
  const changedPaths = new Set<string>()
  let sweep: Promise<void> | undefined

  /**
   * Has the dropped folder at `rel` or above it tried again, in a step of
   * its own that serves every path waiting by then. Each file that moves out
   * of a dropped folder is a changed path in it, and a try for each would
   * look through the folder once per file.
   */
  function retireSoon(rel: string): void {
    changedPaths.add(rel)
    sweep ??= inTurn(async () => {
      sweep = undefined
      const rels = [...changedPaths]
      changedPaths.clear()
      await retire(rels)
    })
  }

  /**
   * Examines every path in the folder. This is how a file created, saved,
   * pinned or freed while nothing was watching is found: before the provider
   * started, while the daemon was away, and when Windows had more changes
   * than it could report. It also fetches a pinned file whose fetch failed,
   * which no callback follows.
   */
  async function scan(): Promise<void> {
    for (const { rel } of walk()) {
      await pace()
      // One path that fails does not fail the rebuild this ends, which would
      // then run again and again without ever reading the change feed.
      await tried(rel).catch((e) =>
        logger.error('folder', 'examine_failed', { id: byRel.get(key(rel))?.id, error: e }),
      )
    }
  }

  /**
   * Makes the entries what the folder's placeholders say, read from nothing
   * else. The entries change in one step at the end, since `answer` reads
   * them at any time, and the walk before it is paced.
   */
  async function load(): Promise<void> {
    const found = new Map<string, Entry>()
    const rootRef = refAndBorn(root).ref
    const refs = new Map<string, string>([['.', rootRef]])
    // A root whose reference number cannot be read is a folder that cannot
    // be read, as `compare` takes it.
    const unreadable: string[] = rootRef ? [] : ['']
    seen = { root: rootRef, items: new Map(), unreadable }
    for (const { rel, directory, stat } of walk('', realpathSync.native(root), unreadable)) {
      await pace()
      const held = cloud.placeholder(abs(rel))
      const ref = stat.ino.toString()
      refs.set(rel, ref)
      const there = seen.items.get(ref)
      // A file at more than one name, a hard link, counts at the first name
      // in name order, as at a name it cannot hold. So does a plain file at a
      // name kept on this PC, unlike a library item's placeholder there.
      if ((there && there.rel < rel) || (!directory && !held && scratch(basename(rel)))) continue
      seen.items.set(ref, {
        ref,
        parent: refs.get(dirname(rel)) ?? '',
        name: basename(rel),
        path: rel.split(sep).join('/'),
        directory,
        born: (stat.birthtimeNs / 100n).toString(),
        id: held ? parseIdentity(held.identity).id : '',
        changed: !held,
        unnamed: held !== null && parseIdentity(held.identity).id === '',
        size: Number(stat.size),
        rel,
      })
      if (!held) continue
      const { id, version, sent } = parseIdentity(held.identity)
      // A program's backup copy of a placeholder carries the same identity,
      // or once `holdBackup` has marked it, one naming no item.
      if (!id || found.has(id)) continue
      try {
        // In sync, the bytes on disk are the version's. Out of sync, they are
        // what the daemon has only if the identity names this state of them.
        found.set(id, {
          id,
          rel,
          directory,
          version,
          sent: held.inSync ? signature(abs(rel)) : sent,
        })
      } catch (e) {
        // Deleted since the walk listed it.
        logger.error('folder', 'unreadable', { error: e as Error })
      }
    }
    byId.clear()
    byRel.clear()
    under.clear()
    for (const entry of found.values()) index(entry)
    for (const [i, rel] of unreadable.entries()) unreadable[i] = rel.split(sep).join('/')
  }

  /** Rebuilds the entries from the folder's placeholders and the daemon's list, then scans. */
  async function refresh(): Promise<string> {
    const started = Date.now()
    const link = detached
    waitingBefore = new Set(agreed.waiting())
    unput.clear()
    unputPaths.clear()
    unseenPaths.clear()
    lastCheckpoint = undefined
    // Read before the folder is, so a change made while this works, whose
    // callback waits for it, is read from the journal again at the next start.
    const reached = journal ? currentPosition(journal) : null
    writtenSince = reached && { from: reached, refs: new Set() }
    early.clear()
    // The comparison below sends a change the daemon refused again, from the
    // journal past the position saved last.
    refused = false
    // Renames and deletes still in their hold are the user's, as when Windows
    // dropped callbacks, and go out before the list that would undo them. A
    // delete whose file is still in the folder is a rename whose callback was
    // lost, which the comparison sends. With the link closed, as at a
    // reconnect, they are taken as below.
    if (linked && queue.length > 0) {
      const there = new Set<string>()
      for (const { rel } of walk()) {
        await pace()
        const held = cloud.placeholder(abs(rel))
        if (held) there.add(parseIdentity(held.identity).id)
      }
      // A delete in a folder that is gone too is left to the comparison,
      // which sends it in that folder's trash entry.
      const folderGone = (rel: string) => dirname(rel) !== '.' && !existsSync(abs(dirname(rel)))
      queue = queue.filter(
        (change) =>
          !change.gone || (!there.has(change.entry.id) && !folderGone(change.to ?? change.rel)),
      )
      await drain(true)
    }
    const deleted = queue.filter((change) => change.gone)
    // A marked backup a program moved back to a deleted file's path is that
    // item's file again. `load` skips a file naming no item, and the delete
    // below would then trash the item on every device.
    for (const { entry } of deleted) if (unhold(entry.rel)) agree(entry)
    // A rename still held is sent by the comparison below, from the rows.
    queue = []
    await load()
    // A delete the daemon was not told of yet is sent now, or the list would
    // bring the file back. Not where its placeholder is still in the folder,
    // which is a rename whose callback was lost.
    for (const { entry } of deleted) {
      if (byId.has(entry.id)) continue
      await daemon('trash', entry.id).then(
        () => agreed.markDeleted(entry.id),
        (e) => {
          logger.error('folder', 'trash_failed', { id: entry.id, error: e })
          refused = true
        },
      )
    }
    let { items, anchor } = await listLibrary()
    // A daemon replaced part way, as by a reset, starts its list again from
    // the top, and the pages before it are another library's.
    if (link !== detached) throw new Error('The daemon changed while the folder was listed')
    // Before the list is applied: an item the library replaced with another
    // of the same name would otherwise find the old placeholder at its path,
    // not be created, and then see the old one removed.
    library = anchorLibrary(anchor)
    linked = true
    agreed.adopt(library)
    // A plain file with a row's reference number, as one the Recycle Bin
    // stripped and that was put back, holds the row's version unless it was
    // edited since, and the missed-changes pass sends only bytes that changed.
    unedited.clear()
    for (const row of agreed.all()) {
      const at = row.ref && !row.directory ? seen.items.get(row.ref) : undefined
      if (!at || at.directory || at.id || row.state === 'pending') continue
      // One renamed or deleted since the folder was read counts as changed.
      const { hash } = await hashOf(abs(at.rel)).catch(() => ({ hash: '' }))
      if (hash === row.version) unedited.add(at.ref)
    }
    const listing = async () => {
      const next = await listLibrary()
      if (link !== detached) throw new Error('The daemon changed while the folder was listed')
      return next
    }
    putFolders.clear()
    // Nothing else is sent until the library has answered the pass, since
    // every step takes its turn after this one. A pass that fails leaves the
    // link closed, as while the daemon is away. A save or rename made before
    // the next try and sent stamped now would be later than the batch's
    // older move of the same file, which the batch sent again would then not
    // reach. The next start's comparison sends it with its own time.
    const sentChanges = await sendMissedChanges({
      agreed,
      started,
      folder: snapshot,
      journal: () => journalTimes(reached),
      list: async () => (await listing()).items,
      applyBatch: (batch) => daemon('applyBatch', batch),
      // A file whose put fails is left to the next start, which sends it with
      // its journal time. The scan below would stamp it now.
      put: (bytes, sending) =>
        put(bytes, sending).catch((e) => {
          const rel = bytes.path.split('/').join(sep)
          unput.set(key(rel), existsSync(abs(rel)) ? signature(abs(rel)) : '')
          unputPaths.add(bytes.path)
          throw e
        }),
      retag,
    }).catch((e) => {
      linked = false
      throw e
    })
    // Listed again once the daemon has what was done here, which the first
    // list would otherwise undo.
    if (sentChanges) ({ items, anchor } = await listing())
    // A file or folder the Recycle Bin stripped and that was put back is its
    // row's item again, whether it was put back before its delete was sent
    // or the pass placed its deleted row again. The pass sends no bytes for
    // one that holds its version, and the scan would send it as a new file.
    const listed = new Set(items.map((item) => item.id))
    reclaimPlaced(listed)
    await agreed.batch(async () => {
      // An item neither listed nor in the folder: one the library dropped
      // while the provider was not running, or one whose placeholder was
      // never made, as where `apply` found its path taken. A deleted item's
      // row stays for as long as the library's trash keeps a file.
      const now = Date.now()
      for (const row of agreed.all()) {
        if (row.state === 'deleted' && now - (row.deletedAt ?? 0) < TRASH_AUTO_PURGE_AGE) continue
        if (!listed.has(row.id) && !byId.has(row.id)) agreed.drop(row.id)
      }
      await removeAll([...byId.values()].filter((entry) => !listed.has(entry.id)))
      // While a folder cannot be read, a file placed before that is not found
      // can be in it, still there or moved there. Placing it again would make
      // a second copy at the library's path, and would mark its row as not
      // placed, so a delete made in that folder would come back once it can be
      // read. The start that reads the folder compares those rows instead,
      // and their paths are held back with the folder's, since one moved in
      // and deleted there with no journal record, as after a gap, is under
      // neither the folder's path nor any path the folder shows.
      const pathOf = rowPaths(agreed.all())
      const unseen = (item: ProviderItem) => {
        const row = agreed.get(item.id)
        if (row?.state !== 'placed' || row.ref === '' || seen.items.has(row.ref)) return false
        const path = pathOf(row)
        if (path !== undefined) unseenPaths.add(path)
        return true
      }
      await applyKeeping(seen.unreadable?.length ? items.filter((item) => !unseen(item)) : items)
    })
    await scan()
    if (reached && !outstanding()) agreed.savePosition(reached, heldBack())
    // Saved only here, so a start that fails part way and is tried again
    // still holds the position for a path that held it the first time.
    agreed.setWaiting(heldBack())
    return anchor
  }

  /**
   * Gives the placeholder of the file `id` the id of the library's `item`,
   * keeping its version, its in-sync mark and what tells a save from the
   * daemon's bytes. False only where Windows refuses the update, as for a
   * file a program holds open, which then keeps the old id. A file with no
   * placeholder naming `id`, as one retagged before a stop, has nothing to
   * change.
   */
  function retag(id: string, item: ProviderItem): boolean {
    const entry = byId.get(id)
    const held = entry && cloud.placeholder(abs(entry.rel))
    if (!entry || !held || parseIdentity(held.identity).id !== id) return true
    const identity = [item.id, ...held.identity.split('\n').slice(1)].join('\n')
    if (!cloud.update(abs(entry.rel), { ...placeholder(item), identity, inSync: held.inSync })) {
      return false
    }
    byId.delete(id)
    entry.id = item.id
    byId.set(item.id, entry)
    return true
  }

  /**
   * Makes each plain file or folder at a placed row's reference number that
   * row's item again, where the library lists the item. The library's trash
   * holds no folders, so a folder put back with no file in it has none, and
   * made its placeholder it would be removed as an item the library dropped.
   * Left plain, the scan sends it as a new folder.
   */
  function reclaimPlaced(listed: ReadonlySet<string>): void {
    for (const row of agreed.all()) {
      const at =
        row.state === 'placed' && row.ref && listed.has(row.id)
          ? seen.items.get(row.ref)
          : undefined
      // A file whose put failed, whose row the batch moved to it, waits for
      // the next start, as `unput` says.
      if (!at || unput.has(key(at.rel)) || !reclaim(row, at.rel)) continue
      index({ id: row.id, rel: at.rel, directory: row.directory, version: row.version, sent: '' })
      at.id = row.id
    }
  }

  /** Every item of the library, and the anchor its change feed goes on from. */
  async function listLibrary(): Promise<{ items: ProviderItem[]; anchor: string }> {
    const items: ProviderItem[] = []
    let cursor: string | undefined
    let anchor: string | undefined
    while (anchor === undefined) {
      const page = await daemon<ProviderPage>(
        'list',
        WORKING_SET_ID,
        ...(cursor === undefined ? [] : [cursor]),
      )
      items.push(...page.items)
      cursor = page.cursor
      anchor = page.anchor
    }
    return { items, anchor }
  }

  /** The folder as the last `load` found it, by reference number, and the path of each. */
  let seen: {
    root: string
    items: Map<string, FolderNode & { rel: string }>
    unreadable?: string[]
  } = {
    root: '',
    items: new Map(),
  }

  /** The reference numbers of the plain files that hold their row's version, as `refresh` found them. */
  const unedited = new Set<string>()

  /** The folder for `sendMissedChanges`, with whether each file's bytes changed. */
  function snapshot(): FolderSnapshot {
    for (const item of seen.items.values()) {
      const entry = item.id ? byId.get(item.id) : undefined
      if (entry && !item.directory) item.changed = key(entry.rel) === key(item.rel) && unsent(entry)
      // A copy of a placeholder whose item has no row, or a row naming another
      // file, as the backup a program leaves when it saves by swapping a new
      // file in, which the running provider sends as a new file. Its send can
      // have been refused, and with the item deleted since, the rebuild would
      // remove it.
      const row = item.id && !item.directory ? agreed.get(item.id) : null
      if (row === undefined || (row && row.ref !== '' && row.ref !== item.ref)) {
        item.changed = cloud.attributes(abs(item.rel))?.hydrated === true
      }
      if (unedited.has(item.ref)) item.changed = false
    }
    return { ...seen, skipped: agreed.skipped() }
  }

  /**
   * What the journal says of every file and folder in the folder or the
   * rows from the position saved last up to `until`, read before the folder
   * was, or a gap, logged, where it cannot cover that time. Records past
   * `until` are left out. The next start reads them again, and one made
   * after the folder was read would give a time later than what the folder
   * shows.
   */
  async function journalTimes(
    until: JournalPosition | null,
  ): Promise<Map<string, ChangeTimes> | 'gap'> {
    if (!journal) return 'gap'
    const refs = [seen.root, ...seen.items.keys(), ...agreed.all().map((row) => row.ref)]
    const read = await readSince(journal, agreed.position(), new Set(refs.filter(Boolean)), until)
    if ('gap' in read) logger.warn('folder', 'journal_gap', { reason: read.gap })
    return 'gap' in read ? 'gap' : read.times
  }

  /**
   * Sends the bytes of the file at `put.path` with their time, as the next
   * version of the file the library has at that path, or a new file, and
   * makes the file that item's placeholder. `sending` is told which file the
   * bytes are read from, as `sendMissedChanges` says.
   */
  async function put(
    { path: to, at, base, ref }: Put,
    sending: (file: PutSource) => void,
  ): Promise<ProviderItem> {
    const rel = to.split('/').join(sep)
    const path = abs(rel)
    const parent = await folderForPut(rel)
    // Bytes saved since the comparison read the journal are newer than `at`,
    // and go with no time, which the daemon stamps as they arrive.
    const timed = refAndBorn(path).ref === ref && !(await writtenAfter(ref))
    // As in `save`.
    const usn = cloud.usn(path)
    const sent = signature(path)
    const item = await staged(path, async (copy) => {
      // The copy holds exactly the bytes sent, which a save landing after
      // the copy does not change.
      const { hash: version, read: size } = await hashOf(copy)
      sending({ ...refAndBorn(path), size, version })
      return daemon<ProviderWriteResult>(
        'create',
        parent,
        basename(rel),
        'file',
        copy,
        ...(timed ? [{ at, base: base ?? null }] : []),
      )
    })
    let entry = byRel.get(key(rel))
    if (entry && entry.id !== item.id) {
      byId.delete(entry.id)
      entry.id = item.id
      byId.set(item.id, entry)
    }
    if (!entry) {
      entry = { id: item.id, rel, directory: false, version: item.contentVersion, sent }
      index(entry)
    }
    // Kept as a past version where another device's later one is current,
    // which the file then takes.
    if (item.stale) {
      entry.version = signature(path) === sent ? (await hashOf(path)).hash : item.contentVersion
      await behind(entry, item, usn, sent)
      return item
    }
    entry.version = item.contentVersion
    entry.sent = sent
    await mark(entry, item, sent, usn)
    return item
  }

  /**
   * The id of the folder holding `rel`, for a put of the missed-changes pass,
   * found through the library by path, level by level, and made there where
   * the library has none. Not by the id a placeholder holds: another
   * device's rename or trash of the folder can have taken that id from the
   * library since the folder was read, and a put by it would fail at every
   * start. A folder on the way with no entry, one made or moved in while the
   * provider was not running, becomes the placeholder of the folder the
   * library answers with, and nothing in it is examined. The pass puts each
   * file in it with its own time, and an examine, as `parentId` makes, would
   * send each first with none. Its row stays pending until the rebuild after
   * the pass places it, so a start after a stop in between still compares
   * everything in it, the files not put yet included.
   */
  async function folderForPut(rel: string): Promise<string | null> {
    const names = rel.split(sep)
    let parent: string | null = null
    for (let depth = 1; depth < names.length; depth++) {
      const dir = names.slice(0, depth).join(sep)
      const item: ProviderItem =
        putFolders.get(key(dir)) ?? (await daemon('create', parent, names[depth - 1], 'dir'))
      putFolders.set(key(dir), item)
      if (!byRel.has(key(dir))) {
        const sent = signature(abs(dir))
        const entry = { id: item.id, rel: dir, directory: true, version: item.contentVersion, sent }
        index(entry)
        // Pending, with the folder's reference number, which a move of it
        // out of the folder before the next start is found by.
        agree(entry, { parentId: parent, name: item.name }, 'pending')
        await mark(entry, item, sent, null)
      }
      parent = item.id
    }
    return parent
  }

  /**
   * The position the start's comparison read the journal to, moved on by
   * each read since, and the files those reads found written to.
   */
  let writtenSince: { from: JournalPosition; refs: Set<string> } | 'gap' | null = null

  /**
   * Whether the file `ref` was written to since the comparison read the
   * journal, read on from where the last call stopped. A journal that cannot
   * say counts as written.
   */
  async function writtenAfter(ref: string): Promise<boolean> {
    if (!journal || writtenSince === null) return false
    if (writtenSince !== 'gap') {
      const until = currentPosition(journal)
      const refs = new Set([seen.root, ...seen.items.keys()].filter(Boolean))
      const read = await readSince(journal, writtenSince.from, refs, until)
      if ('gap' in read) writtenSince = 'gap'
      else {
        for (const [r, t] of read.times) if (t.written !== undefined) writtenSince.refs.add(r)
        if (until) writtenSince.from = until
      }
    }
    return writtenSince === 'gap' || writtenSince.refs.has(ref)
  }

  /** The library's folder at each path a put of this start reached, by `key`. */
  const putFolders = new Map<string, ProviderItem>()

  /**
   * The paths whose last examine failed, which can hold a change not sent,
   * by `key`, each with '/' as `savePosition` takes it.
   */
  const failing = new Map<string, string>()

  /**
   * The paths of the files whose put failed at the last start, each with the
   * file's signature when the put failed.
   */
  const unput = new Map<string, string>()
  /** The same files by their paths with '/', as `savePosition` takes them. */
  const unputPaths = new Set<string>()
  /** The paths of the placed files this start did not place, since they can be in a folder it could not read. */
  const unseenPaths = new Set<string>()
  /**
   * Whether the file at `rel` still holds bytes whose put failed at the last
   * start. They wait for the next start, which sends them with their journal
   * time. Sent before then, by a scan, a callback or the watch, they would be
   * stamped now, after newer versions other devices made while the app was
   * closed. A save made since changes the signature and is sent as usual.
   */
  const waitsForStart = (rel: string): boolean => {
    const mark = unput.get(key(rel))
    return mark !== undefined && mark === (existsSync(abs(rel)) ? signature(abs(rel)) : '')
  }

  /** Whether the daemon refused a rename or a delete made here since the last rebuild. */
  let refused = false

  /** The position handed to the last checkpoint since the last rebuild, which saves one of its own. */
  let lastCheckpoint: JournalPosition | undefined

  /** The paths that held the position back at the last start that finished, read when this one began. */
  let waitingBefore = new Set<string>()
  /**
   * The paths that hold the position back now: those that could not be read,
   * the files not placed because of them, the files whose put failed, and
   * the paths whose examine failed.
   */
  const heldBack = () => [
    ...(seen.unreadable ?? []),
    ...unseenPaths,
    ...unputPaths,
    ...failing.values(),
  ]

  /**
   * Whether a change made here may not be in the rows, so the journal
   * position up to now is not saved and the next start reads the journal
   * from before it: a rename or delete on hold, one the daemon refused, or a
   * path first found unreadable, whose examine first failed, or whose put
   * first failed, at this start. One that held it at the start before too
   * does not, since a folder that never becomes readable, a file another
   * program always holds open, or a file the daemon always refuses would
   * hold it for good, and the journal would then be read from further back
   * at every start until Windows had dropped the records. The position is
   * saved with that path instead (`skipped`), and the start that gets past
   * it compares all that is under it.
   */
  const outstanding = () =>
    queue.length > 0 || refused || heldBack().some((path) => !waitingBefore.has(path))

  async function tried(rel: string): Promise<void> {
    try {
      await examine(rel)
      failing.delete(key(rel))
    } catch (e) {
      failing.set(key(rel), rel.split(sep).join('/'))
      throw e
    }
  }

  /**
   * Applies a batch and keeps for the next page of the change feed the items
   * that have no place yet: one `apply` threw `Occupied` for, and one whose
   * folder is not in the folder yet.
   */
  async function applyKeeping(items: ProviderItem[], known?: ReadonlySet<string>): Promise<void> {
    for (const item of await applyAll(items, known)) early.set(item.id, item)
    for (const item of items) {
      if (item.parentId !== null && !byId.has(item.parentId)) early.set(item.id, item)
    }
  }

  /**
   * Removes what it can of `entry` and what is inside it: each file the
   * library dropped that Windows lets go of, then each dropped folder with
   * nothing left in it. What stays keeps its entry. That is whatever `prune`
   * answers `busy` for, and a folder with something left in it or with an
   * item the library still has, which is yet to move out. A file holding
   * bytes never sent stays as a new file.
   */
  async function remove(entry: Entry): Promise<void> {
    const dropped = withInside(entry).filter((inside) => inside.dropped)
    // Longest path first, so a folder comes after everything in it.
    const saved: string[] = []
    for (const inside of dropped.sort((a, b) => b.rel.length - a.rel.length)) {
      await pace()
      const path = abs(inside.rel)
      // A folder goes only once no entry is left in it.
      if (inside.directory && under.has(key(inside.rel))) continue
      const left = cloud.attributes(path) === null ? 'removed' : prune(cloud, root, path, library)
      if (left === 'busy' || (left === 'unsent' && inside.directory)) continue
      if (left === 'unsent') {
        saved.push(inside.rel)
        kept.add(inside.id)
      }
      byId.delete(inside.id)
      unplace(inside)
      agreed.drop(inside.id)
    }
    // After the pass, since sending one makes its folder a library folder again.
    for (const rel of saved) await examine(rel)
  }

  /**
   * The ids of files `remove` kept for bytes saved here and never sent, each
   * sent as a new file. The library dropped the item, as it does for a
   * delete on another device, and taking it out of the trash would undo that
   * delete on every device, and for a file a folder delete took, bring back
   * the whole folder.
   */
  const kept = new Set<string>()

  /** The folder furthest up that the library dropped with the entry at `rel`, or that entry. */
  function top(rel: string): Entry | undefined {
    let found: Entry | undefined
    for (let at = byRel.get(key(rel)); at?.dropped; at = byRel.get(key(dirname(at.rel)))) found = at
    return found
  }

  /**
   * Tries again to remove what stayed of the items the library dropped, at
   * each of `rels` or above it, each dropped folder once.
   */
  async function retire(rels: Iterable<string>): Promise<void> {
    for (const entry of new Set([...rels].flatMap((rel) => top(rel) ?? []))) {
      // One that cannot be removed does not fail the page or the rebuild,
      // which would then run again and again and fail the same way. It stays
      // dropped, and is tried again like any other that stays.
      await remove(entry).catch((e) =>
        logger.error('folder', 'remove_failed', { id: entry.id, error: e }),
      )
    }
  }

  /**
   * Removes the items the library no longer shows. Each is named by the
   * library itself. What is inside a dropped folder is not taken as dropped
   * with it, since the library can name the folder on one page of the change
   * feed and what it did with each file in it on a later one, and a file it
   * moved out would come back as a placeholder with no bytes and no pin.
   */
  async function removeAll(gone: Entry[]): Promise<void> {
    for (const entry of gone) entry.dropped = true
    await retire(gone.map((entry) => entry.rel))
  }

  /** Serves one read of a placeholder, a range from the daemon at a time. */
  async function serve(fetch: CloudEvent): Promise<void> {
    await first
    const { id, version } = parseIdentity(fetch.identity)
    let end = fetch.offset + fetch.length
    let offset = fetch.offset
    try {
      while (offset < end) {
        const dest = join(handoffDir, crypto.randomUUID())
        let served: ProviderRangeResult
        let data: Buffer
        try {
          served = await daemon<ProviderRangeResult>(
            'fetchRange',
            id,
            dest,
            offset,
            Math.min(FETCH_CHUNK, end - offset),
            version,
            // A placeholder holds ranges of one version, so another is refused.
            true,
          )
          // Windows asks for whole 4 KB blocks, so the last range of a
          // file runs past its end, where the daemon has nothing to serve.
          end = Math.min(end, served.item.size)
          if (offset >= end) break
          if (served.bytes <= 0) throw new Error('The daemon served no bytes')
          // A daemon on Windows puts the range at the front of the file.
          data = readFileSync(dest)
        } finally {
          rmSync(dest, { force: true })
        }
        // Another device's version can take the placeholder while the daemon
        // answers, and these bytes would then be written into it.
        if (byId.get(id)?.version !== version) throw new Error('The file has a newer version')
        cloud.transfer(fetch, data, served.offset)
        offset = served.offset + served.bytes
      }
      // Windows waits out its minute on a fetch that is neither served nor failed.
      if (offset === fetch.offset && fetch.length > 0) throw new Error('The file has no such range')
    } catch (e) {
      cloud.failTransfer(fetch, offset, (end > offset ? end : fetch.offset + fetch.length) - offset)
      logger.error('folder', 'fetch_failed', { id, error: e as Error })
    }
    const entry = byId.get(id)
    if (entry && cloud.attributes(abs(entry.rel))?.hydrated) changed()
  }

  async function handle(event: CloudEvent): Promise<void> {
    const { id } = parseIdentity(event.identity)
    const entry = byId.get(id)
    if (!entry) return
    if (entry.dropped) {
      if (event.type === Callback.closed) await retire([entry.rel])
      return
    }
    // Windows names the placeholder by its real path, which is not under
    // `root` as given when that is reached through a junction, and every
    // rename would then read as a move out of the folder.
    const rel = relative(realpathSync.native(root), event.path)
    switch (event.type) {
      case Callback.opened:
        opened.add(entry.id)
        return
      case Callback.closed:
        return settle(entry)
      case Callback.dehydrated:
        changed()
        return
      case Callback.deleted:
        // Not the entry's own file: a program's backup copy of it. Or its
        // path was too long for the callback to carry, and the watch finds it gone.
        if (key(rel) !== key(entry.rel)) return
        // A program that saves by writing a new file over the old one
        // deletes the placeholder, and the new file is the save.
        return examine(entry.rel)
      case Callback.renamed: {
        // As for `save`. The next rebuild compares the folder with the rows,
        // which finds the rename or the move out of the folder.
        if (!linked) return
        // A path too long for the callback to carry. The rebuild finds the
        // rename by comparing the folder with the rows, and sends it.
        if (!event.path) {
          await rebuild()
          // As after the rebuild for callbacks that were lost.
          return changed()
        }
        // A program's backup copy of the file carries the same identity, and
        // the file's own placeholder is then still at its path. Taking the
        // copy's move for the file's would rename or trash the file itself.
        const there = cloud.placeholder(abs(entry.rel))
        if (key(rel) !== key(entry.rel) && parseIdentity(there?.identity ?? '').id === entry.id) {
          return
        }
        // A path outside the folder is a move out of it.
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return trash(entry)
        // The provider's own move of the file for the library, which Windows
        // reports too. One that changes only the case is another path.
        if (rel === entry.rel) return
        // A program that saves by swapping a new file in renames the
        // placeholder to its backup name, and the new file is the save. A
        // placeholder at the old path is some other item, moved there since.
        const old = abs(entry.rel)
        // Nor is a file with no bytes one a program swapped a save in for,
        // as `swapFor` says, nor is a folder a save.
        if (
          !entry.directory &&
          key(rel) !== key(entry.rel) &&
          cloud.attributes(old) &&
          !cloud.placeholder(old) &&
          !statSync(old).isDirectory() &&
          cloud.attributes(abs(rel))?.hydrated !== false
        ) {
          holdBackup(rel, entry)
          return settle(entry)
        }
        // A folder's rename goes at once, after what is queued, which names
        // the folders as the daemon still has them.
        if (entry.directory) await drain(true)
        const from = entry.rel
        // Before the daemon is told, so that a change at either path finds the
        // entry where the file is, and a call that fails leaves it there.
        reindex(entry, rel)
        if (!entry.directory) return enqueue(entry, from, rel)
        await rename(entry, rel).catch((e) => {
          refusedChange()
          throw e
        })
        // A file made in the folder that was being sent as the folder was
        // renamed was looked for at its old path, and no other change names it.
        for (const name of existsSync(abs(rel)) ? readdirSync(abs(rel)) : []) {
          if (!byRel.has(key(join(rel, name)))) examineSoon(join(rel, name))
        }
      }
    }
  }

  /** Tells the daemon of a rename made here, to `to`, and takes the item it answers with. */
  async function rename(entry: Entry, to: string): Promise<void> {
    const item = await daemon<ProviderItem>('rename', entry.id, await parentId(to), basename(to))
    // The daemon merges a file renamed onto another's name into that file.
    if (item.id !== entry.id) {
      agreed.drop(entry.id)
      // That file's own entry, where it had one here, is at no path now.
      const merged = byId.get(item.id)
      if (merged) unplace(merged)
      byId.delete(entry.id)
      entry.id = item.id
      byId.set(item.id, entry)
      const path = abs(entry.rel)
      // Taken before `held` is read, so that a save made since fails the
      // update, which would otherwise mark the save in sync.
      const usn = cloud.usn(path)
      const held = cloud.placeholder(path)
      // Still the library that had these bytes, if any did. An identity in
      // sync names none, and its bytes are this library's.
      const had = held?.inSync ? (library ?? '') : parseIdentity(held?.identity ?? '').library
      const inSync = held?.inSync ?? false
      const { outcome, sent } = await markUnlessSaved(
        entry.id,
        path,
        item.contentVersion,
        { usn, sent: entry.sent },
        (usn, sent) => cloud.update(path, placeholder(item, inSync, sent, had), false, false, usn),
        // Out of sync, naming bytes the daemon has.
        (usn, sent) => cloud.update(path, placeholder(item, false, sent, had), false, false, usn),
      )
      if (outcome !== 'saved') entry.sent = sent
      // Named with no signature, the save reads as one of the merged item,
      // and the watch or the program's close sends it.
      if (outcome === 'saved') cloud.update(path, placeholder(item, false))
      // The file's next change marks it in sync where its version has uploaded.
      if (outcome === 'refused') entry.newer = item
      // The identity now names the merged item's version, and a read is
      // served only where the two agree.
      entry.version = item.contentVersion
    }
    // Where the library has it, which a later rename here, still to be sent,
    // can have moved the file on from.
    agree(entry, item, 'placed', true)
    logger.info('folder', 'renamed', { id: entry.id })
  }

  /**
   * The renames and deletes of files the daemon has not been told of yet, in
   * the order they were made. The daemon knows a file by its name, and takes
   * a file sent to a name another still has for a new version of that one. So
   * it is told of these in order, and of nothing else that names a path
   * before them: a new file, and a folder's rename or delete, first wait for
   * these to go. Each waits `renameHoldMs` for a file to be swapped in.
   */
  let queue: Change[] = []
  const queued = (entry: Entry) => queue.some((change) => change.entry === entry)

  /** Queues a file's rename from `rel` to `to`, or with no `to` its delete. */
  function enqueue(entry: Entry, rel: string, to?: string): void {
    queue.push({ entry, rel, to, gone: to === undefined, due: Date.now() + renameHoldMs })
    sendLater()
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  /** Has the queue sent once its first change is due. */
  function sendLater(): void {
    if (timer || queue.length === 0) return
    timer = setTimeout(
      () => {
        timer = undefined
        inTurn(() => drain(false)).catch((e) => logger.error('folder', 'send_failed', { error: e }))
      },
      Math.max(0, queue[0].due - Date.now()),
    )
  }

  /**
   * The queued change whose file a program saved by putting the plain file
   * now at `rel` in its place. A program that saves that way has read the old
   * file. A renamed file with no bytes on this PC was renamed by the user,
   * and the file at its old name is a new one. Taken for a save, it would
   * leave the renamed file with a version no read of it is served.
   */
  function swapFor(rel: string): Change | undefined {
    const path = abs(rel)
    if (byRel.has(key(rel)) || !existsSync(path) || cloud.placeholder(path)) return
    if (scratch(basename(rel)) || statSync(path).isDirectory()) return
    return queue.find(
      (change) =>
        key(change.rel) === key(rel) &&
        (change.gone || cloud.attributes(abs(change.entry.rel))?.hydrated !== false),
    )
  }

  let draining = false
  /**
   * Tells the daemon of the queued changes that are due, in order. With
   * `wait`, of all of them, each once it is due.
   */
  async function drain(wait: boolean): Promise<void> {
    // Sending a change can lead back here, for a folder it has to make first.
    // As for `save`, nothing is sent while the link is closed.
    if (draining || !linked) return
    draining = true
    try {
      for (let change = queue[0]; change; change = queue[0]) {
        const left = change.due - Date.now()
        if (left > 0 && !wait) break
        if (left > 0) await Bun.sleep(left)
        const failed = change.gone ? 'trash_failed' : 'rename_failed'
        const { id } = change.entry
        await send(change).catch((e) => {
          logger.error('folder', failed, { id, error: e })
          refusedChange()
        })
        // One that failed before it was taken off is not tried again, or the
        // loop would try it without end and nothing else would get a turn.
        if (queue[0] === change) queue.shift()
      }
    } finally {
      draining = false
      sendLater()
    }
  }

  /** Tells the daemon of the first queued change, or sends the file swapped in for its file. */
  async function send(change: Change): Promise<void> {
    const { entry } = change
    // The watch examines a path only once it has been quiet for a moment, so
    // a file put in the old one's place just before now may not have been
    // looked at yet.
    if (swapFor(change.rel) === change) return swappedIn(change, change.rel)
    // The program moved the marked backup back to this path, undoing its swap
    // save, so the item is still there.
    if (change.gone && unhold(change.rel)) return examine(change.rel)
    queue.shift()
    // A file sent since was given the item, as `index` says.
    const current = byId.get(entry.id)
    if (current && current !== entry) return
    if (change.to && !change.gone) return rename(entry, change.to)
    await daemon('trash', entry.id)
    agreed.markDeleted(entry.id)
    logger.info('folder', 'trashed', { id: entry.id })
  }

  /** Sends a file that appeared where a queued change's file was as a save of that file. */
  async function swappedIn(change: Change, rel: string): Promise<void> {
    const { entry } = change
    // With what was done to the file after that change, which the save undoes.
    const at = queue.indexOf(change)
    queue = queue.filter((other, i) => other.entry !== entry || i < at)
    // A deleted backup took the entry out of the index.
    if (change.gone) index(entry)
    const backup = entry.rel
    reindex(entry, rel)
    // A backup left as it is is examined once the hold passes, by when a
    // program that means to delete it has, and one still there is then sent
    // as a file of its own.
    if (!change.gone && !holdBackup(backup, entry)) {
      setTimeout(() => examineSoon(backup), renameHoldMs)
    }
    await save(entry)
  }

  /**
   * Each backup `holdBackup` holds, by path: where it is, the item it was the
   * file of, and the timer that ends its hold. `examine` leaves a held path
   * until then.
   */
  const holding = new Map<
    string,
    { rel: string; of: Entry; timer: ReturnType<typeof setTimeout> }
  >()

  /**
   * Makes the backup a swap save left at `rel` a new file made here, where
   * its bytes may be nowhere else, and answers whether it did. The daemon
   * drops a replaced version that never uploaded, so a backup out of sync
   * can be the only copy. With the item's identity, `prune` would take it
   * for bytes the daemon holds and delete it when the library drops its
   * folder, and a rebuild could give it the item's entry. So its identity is
   * made to name no item, and `examine` leaves it until the hold passes, by
   * when a program that means to delete it has. A program that undoes its
   * swap by moving the backup back inside the hold has it named the item's
   * file again by `unhold`.
   *
   * A backup in sync is left as it is. The library has its bytes as a
   * version of the item, and keeping it would bring back a folder another
   * device trashed. So is one under a scratch name, which is never sent, and
   * a path that holds another item's file by the time a late callback is
   * handled.
   */
  function holdBackup(rel: string, of: Entry): boolean {
    const path = abs(rel)
    const held = cloud.placeholder(path)
    if (
      scratch(basename(rel)) ||
      !held ||
      held.inSync ||
      parseIdentity(held.identity).id !== of.id
    ) {
      return false
    }
    // `update` sets the size and times only with a dehydrate.
    const copy = { identity: `\n${of.version}`, size: 0, createdAt: 0, modifiedAt: 0 }
    let error: Error | undefined
    let marked = false
    try {
      marked = cloud.update(path, { ...copy, directory: false, inSync: false })
    } catch (e) {
      error = e as Error
    }
    // An unmarked backup keeps the item's identity, which `examine` uses to
    // tell it is a backup, and `prune` can still take it for bytes the
    // daemon holds.
    if (!marked) logger.warn('folder', 'backup_unmarked', { id: of.id, error })
    // A second swap to the same backup name inside the hold starts its hold again.
    clearTimeout(holding.get(key(rel))?.timer)
    const hold = { rel, of, timer: setTimeout(end, renameHoldMs) }
    function end(): void {
      // Moved away while the item's delete is queued, it can be the item's
      // file moved back, which `unhold` can tell only while the hold stands.
      if (!existsSync(path) && queue.some(({ gone, entry }) => gone && entry.id === of.id)) {
        hold.timer = setTimeout(end, renameHoldMs)
        return
      }
      holding.delete(key(rel))
      examineSoon(rel)
    }
    holding.set(key(rel), hold)
    return true
  }

  /**
   * Names the file at `rel` its item's again, and answers its placeholder,
   * where it is a backup `holdBackup` marked that a program moved back to the
   * item's path inside the hold, undoing its swap save, while the delete of
   * the file it had swapped in is queued. `examine` then takes it for the
   * deleted file put back. Left naming no item, it would be sent as a new
   * file, and the queued delete would trash the item on every device. The
   * identity names no bytes the daemon was sent, since the daemon has the
   * swapped-in file's by now, so the backup's are sent as a save.
   */
  function unhold(rel: string): ReturnType<CloudFiles['placeholder']> {
    const path = abs(rel)
    if (parseIdentity(cloud.placeholder(path)?.identity ?? 'none').id !== '') return null
    // By id, since a rebuild inside the hold makes the item a new entry.
    const deleted = (of: Entry) =>
      queue.find(({ gone, entry }) => gone && entry.id === of.id && key(entry.rel) === key(rel))
        ?.entry
    const hold = [...holding.values()].find(
      ({ of, rel: backup }) => !existsSync(abs(backup)) && deleted(of),
    )
    const entry = hold && deleted(hold.of)
    if (!hold || !entry) return null
    const { id, version } = entry
    const item = { identity: `${id}\n${version}`, size: 0, createdAt: 0, modifiedAt: 0 }
    let error: Error | undefined
    let named = false
    try {
      named = cloud.update(path, { ...item, directory: false, inSync: false })
    } catch (e) {
      error = e as Error
    }
    // Still naming no item, it is sent as a new file and the item is trashed.
    if (!named) {
      logger.warn('folder', 'backup_not_renamed_back', { id, error })
      return null
    }
    clearTimeout(hold.timer)
    holding.delete(key(hold.rel))
    return cloud.placeholder(path)
  }

  /**
   * Answers one of the daemon's questions over the mount link. Not in turn
   * with the rest: the daemon gives up on an answer after a minute, and the
   * turn can be held for longer. Every verb reads the entries and asks
   * Windows, and every step that changes an entry does so without a wait in
   * the middle.
   */
  async function answer(verb: MountRequestFrame['verb'], stackIds: string[]): Promise<unknown> {
    await first
    const hydrated = (entry: Entry | undefined): entry is Entry =>
      entry !== undefined &&
      !entry.directory &&
      !entry.dropped &&
      cloud.attributes(abs(entry.rel))?.hydrated === true &&
      inside(abs(entry.rel))
    // A file holding bytes other than its library version's is left out:
    // one waiting for a program to close it before taking another device's
    // version, and one saved here and not sent. So is one waiting for that
    // close before it moves. The daemon records a listed
    // file as holding the version the library shows.
    if (verb === 'list') {
      const held: string[] = []
      // Paced, since this asks Windows about every entry, and a library with
      // many files on the PC would hold up its reads meanwhile.
      for (const entry of [...byId.values()]) {
        await pace()
        if (hydrated(entry) && !entry.newer && !unsent(entry)) held.push(entry.id)
      }
      return held
    }
    const results: Record<string, string> = {}
    for (const id of stackIds) {
      const entry = byId.get(id)
      if (verb === 'dehydrate') {
        results[id] = hydrated(entry) ? cloud.dehydrate(abs(entry.rel)) : 'done'
      } else if (hydrated(entry)) {
        results[id] = 'asked'
        void inTurn(() => save(entry)).catch((e) =>
          logger.error('folder', 'resend_failed', { id, error: e }),
        )
      } else {
        results[id] = 'not-hydrated'
      }
    }
    return results
  }

  // Every step that changes the entries runs one at a time, since each reads
  // the entries and the folder and then changes both. A read and the daemon's
  // questions run outside it, as `handle` and `answer` say. Paced, since the
  // steps queued behind a rebuild otherwise run one after another with no
  // turn between them.
  let last: Promise<unknown> = Promise.resolve()
  function inTurn<T>(task: () => Promise<T>): Promise<T> {
    const run = last.then(() => pace()).then(task)
    last = run.catch(() => {})
    return run
  }

  // The daemon can ask over the mount link, Windows for a file's bytes, and
  // the folder's watch can see a change, before the first rebuild has the
  // daemon's list. With no entries, a list would answer that the folder holds
  // nothing, a dehydrate that every file is gone, a read that its file has
  // another version, and a changed path would read as a placeholder of an
  // item the library no longer shows. A question and a read wait for this,
  // and a changed path takes its turn after it.
  const first = inTurn(load).catch((e) => logger.error('folder', 'load_failed', { error: e }))

  /** The scan that has been asked for and has not started. */
  let scanSoon: Promise<void> | undefined

  /** A rebuild failed part way, with the entries reset, so the next page of changes rebuilds first. */
  let stale = false
  /**
   * The daemon refused a rename or delete made here. The next page of
   * changes rebuilds at once, rather than whenever the item next changes, and
   * the rebuild's comparison sends the change again.
   */
  function refusedChange(): void {
    refused = true
    stale = true
  }
  async function rebuild(): Promise<string> {
    stale = true
    const anchor = await refresh()
    stale = false
    return anchor
  }

  return {
    refresh: () => inTurn(rebuild),
    /** The daemon's link closed. The folder applies nothing from a library until the next rebuild. */
    detach(): void {
      linked = false
      detached++
    },
    /**
     * Examines every path, once for all the calls made before it starts.
     * Windows can drop its changes many times while a large library is being
     * laid out, and a walk for each would look at every path each time.
     */
    scan: () =>
      (scanSoon ??= inTurn(() => {
        scanSoon = undefined
        return scan()
      })),
    /** Acts on a path that changed. Settles once a dropped folder it is in has been tried again. */
    examine: (rel: string) => inTurn(() => tried(rel)).then(() => sweep),
    /**
     * Applies one page of the daemon's change feed, and answers with it. A
     * page given as a function is read in turn. One read before a save or a
     * rename made here was answered names the version or the path that change
     * replaced, and applied after it would take the file back to it.
     */
    changes: (read: ProviderChanges | (() => Promise<ProviderChanges>)) =>
      inTurn(async () => {
        if (stale) {
          await rebuild()
          changed()
        }
        const page = typeof read === 'function' ? await read() : read
        if (page.expired) return page
        // From a daemon whose link closed. The next rebuild lists it again.
        if (!linked) return page
        const known = new Set(early.keys())
        for (const item of page.items) early.set(item.id, item)
        for (const id of page.deletedIds) early.delete(id)
        const items = [...early.values()]
        early.clear()
        await agreed.batch(async () => {
          await removeAll(page.deletedIds.flatMap((id) => byId.get(id) ?? []))
          await applyKeeping(items, known)
        })
        return page
      }),
    /**
     * Acts on one callback from Windows. `dropped` stands for callbacks
     * Windows made and the queue lost, any of which may be a rename or a
     * delete, so everything is rebuilt before a path is examined again. A
     * read is served out of turn: Windows gives it a minute, a rebuild can
     * hold the turn for longer, and serving one changes no entry.
     */
    handle(event: CloudEvent | 'dropped'): Promise<void> {
      if (event === 'dropped') {
        // The daemon reads the files the folder holds again, since a list it
        // was given during the rebuild can be from before the list was applied.
        return inTurn(async () => {
          await rebuild()
          changed()
        })
      }
      return event.type === Callback.fetch ? serve(event) : inTurn(() => handle(event))
    },
    answer,
    /**
     * Saves the position handed to the checkpoint before this one as the
     * point up to which the folder's changes are handled, after every step
     * queued before it, while the daemon is linked and nothing is outstanding
     * (`outstanding`). Windows calls back about a rename or a delete once it
     * is made, so the position read now can be past a change whose callback
     * is not taken yet. A change made since is read again at the next start.
     */
    checkpoint: (position: JournalPosition) =>
      inTurn(async () => {
        const before = lastCheckpoint
        lastCheckpoint = position
        if (before && linked && !outstanding()) agreed.savePosition(before, heldBack())
      }),
    /**
     * Tells the daemon which files were opened since the last call, to count
     * as used. Ones it could not be told, as while it restarts, go with the
     * next call, since a copy whose use goes uncounted can be freed early.
     */
    async touchOpened(): Promise<void> {
      const ids = [...opened]
      if (ids.length === 0) return
      opened.clear()
      try {
        await daemon('touch', ids)
      } catch (e) {
        for (const id of ids) opened.add(id)
        throw e
      }
    },
  }
}
