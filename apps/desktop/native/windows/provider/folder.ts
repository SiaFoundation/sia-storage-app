/*
 * The library's folder in File Explorer: what it holds, and what to do about
 * each change to the library and each thing Windows or the daemon asks.
 *
 * It does what the File Provider extension does on macOS, in the shape
 * Windows asks for. The library arrives as items the daemon lists and as its
 * change feed, and each one becomes a placeholder, a move, a new version or a
 * removal in the folder. Windows calls back about a placeholder that was
 * read, opened, closed or dehydrated, and a file pinned or freed in Explorer
 * shows as a change to its path. And the daemon asks over its mount link for
 * files to be dehydrated, handed back or listed. No file is handed back,
 * since that is a save, which is not sent yet.
 *
 * Nothing is kept between runs. A placeholder's identity holds the item id,
 * the content version its bytes belong to and, while that version has not
 * uploaded, what tells its bytes from a save and which library the daemon
 * had them in, so `refresh` rebuilds everything from the folder and the
 * daemon's list. Bytes that have not uploaded count as the daemon's only in
 * the library that had them. A library that replaced it, as any reset does,
 * never had them, so to it they are a save, which the folder keeps.
 *
 * Not handled yet: what is done to the folder's own files. A file or folder
 * made there, a save, a rename, a move and a delete do not reach the library,
 * and a file saved there keeps its bytes when the library moves on. A
 * placeholder renamed, moved or deleted there is put back by the next rebuild.
 *
 * An item is left out of the folder when Windows cannot hold its name, when
 * its name holds a path separator, or when another item or a file made here
 * already has its path, including by a name that differs only in case, and
 * so is everything in a folder that is left out. Two
 * items the library gave each other's paths both keep the path they had. A
 * file added to the library on this PC outside the folder cannot be read here
 * until it has uploaded. A folder the library moved while a program holds a
 * file in it open stays where it is until the next rebuild. A save that keeps
 * a file's number, size and time is not seen while the file's version has
 * not uploaded, when Windows has no mark of its own left to show it. Nor is
 * one made to any file in the instant between the check for a save and the
 * file's removal when the library drops it.
 * Signing out, and a reset of the library, take the folder down as
 * `teardown.ts` says.
 */
import {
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
import { dirname, join, sep } from 'node:path'
import {
  type ProviderChanges,
  type ProviderItem,
  type ProviderPage,
  type ProviderRangeResult,
  WORKING_SET_ID,
} from '@siastorage/core/types'
import { anchorLibrary } from '@siastorage/core/app/providerAnchor'
import { logger } from '@siastorage/logger'
import type { MountRequestFrame } from '@siastorage/node-adapters/mountLink'
import { Callback, type CloudEvent, type CloudFiles, type Placeholder } from './cloudFiles'

/** Bytes asked of the daemon per call. Each transfer restarts the system's 60 second fetch timeout. */
const FETCH_CHUNK = 4 * 1024 * 1024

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

export type FolderOptions = {
  /** The sync root. */
  root: string
  /** Where bytes pass between this process and the daemon. */
  handoffDir: string
  cloud: CloudFiles
  /** Calls a method of the daemon's `app.provider`. */
  daemon<T = unknown>(method: string, ...args: unknown[]): Promise<T>
}

/**
 * What a placeholder's identity holds, a line each: the item id, the content
 * version its bytes belong to, and for a file whose version has not uploaded,
 * its `signature` when the daemon had those bytes and the library, by
 * `anchorLibrary`, that had them. Such a file is made not in sync, the mark
 * Windows also gives one written to since, and the signature is what tells
 * the two apart after a restart.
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
 * A program that saves by replacing the file leaves a new file number, even
 * where it keeps the size and the time.
 */
export function signature(path: string): string {
  const stat = statSync(path, { bigint: true })
  return `${stat.ino}:${stat.mtimeNs}:${stat.size}`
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

/** An item's path is still taken, by another item or by a file made here, which a later change to the folder can free. */
class Occupied extends Error {}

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
 * since the daemon's copy may not outlive the account.
 */
export function prune(
  cloud: CloudFiles,
  root: string,
  path = root,
  library: string | null = null,
  busy: string[] = [],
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

export function createFolder({ root, handoffDir, cloud, daemon }: FolderOptions) {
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
   * applies nothing from a library.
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
    there.id = item.id
    byId.set(item.id, there)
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
    if (!entry) {
      if (!inside(dirname(abs(rel)))) {
        throw new Error('The library put a file behind a link to outside the folder')
      }
      if (!cloud.create(abs(rel), placeholder(item))) {
        const there = byRel.get(key(rel))
        if (item.kind === 'dir' && there?.directory && there.dropped) return adopt(there, item, rel)
        // An item that has yet to leave the path, or a file made here.
        throw new Occupied('Something is still at the path of a new item')
      }
      const made = {
        id: item.id,
        rel,
        directory: item.kind === 'dir',
        version: item.contentVersion,
        sent: '',
      }
      // Before the stamp, which can throw: a placeholder with no entry would
      // read as a file made here, and never be served.
      index(made)
      made.sent = stamp(abs(rel), item)
      return
    }
    // The library has the item again.
    entry.dropped = undefined
    let vacated: string | undefined
    if (entry.rel !== rel) {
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
    return vacated
  }

  /** Gives a file the item's version, or the in-sync mark that version's upload calls for. */
  async function match(entry: Entry, item: ProviderItem): Promise<void> {
    if (entry.version !== item.contentVersion) return replace(entry, item)
    // A version waiting for the file to close is out of date once the library
    // is back at the one the file holds.
    entry.newer = undefined
    const path = abs(entry.rel)
    if (!inside(path) || unsent(entry)) return
    const held = cloud.placeholder(path)
    if (!held) return
    if (item.uploaded) {
      if (held.inSync) return
      const { sent } = parseIdentity(held.identity)
      // The version uploaded, and the file is as the daemon had it.
      cloud.update(path, placeholder(item))
      // A file with no bytes holds no save, whatever its identity names.
      entry.sent = cloud.attributes(path)?.hydrated ? sent : signature(path)
      // A save since `unsent` looked would now count as the library's bytes.
      if (unsent(entry)) cloud.update(path, placeholder(item, false))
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
    // Read before `unsent` looks. Read after, a file in sync that was saved
    // to in between would pass for one whose version has not uploaded.
    const held = cloud.placeholder(path)
    // A file saved here keeps its bytes.
    if (unsent(entry)) return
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
    const marked =
      !held.inSync &&
      cloud.update(path, {
        ...placeholder(item),
        identity: [entry.id, entry.version].join('\n'),
        inSync: true,
      })
    // A save made after `unsent` looked and before that mark left the file
    // out of sync, as it already was, and shows only in its signature.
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
    if (before.hydrated) changed()
    if (before.pinned) cloud.hydrate(path)
  }

  /**
   * Acts on what has happened to an entry's file. Applies the item that
   * waited for a program to close it, fetches a file pinned in Explorer, and
   * frees one Explorer asked to free.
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
    } else if (attributes.pinned && !attributes.hydrated) cloud.hydrate(path)
    // Free up space in Explorer marks the file unpinned and leaves removing
    // its bytes to the provider. Windows refuses it for a file out of sync,
    // which is every one whose bytes have not uploaded.
    else if (attributes.unpinned && attributes.hydrated && cloud.dehydrate(path) === 'done') {
      changed()
    }
  }

  /** Acts on a path that changed, which is how a file pinned or freed in Explorer shows. */
  async function examine(rel: string): Promise<void> {
    const entry = byRel.get(key(rel))
    if (entry && !entry.dropped) return settle(entry)
    // A program's own file can be all that kept a folder the library
    // dropped, and Windows makes no callback for one deleted.
    retireSoon(entry ? rel : dirname(rel))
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

  /** Every readable path in the folder, a folder before what is in it. */
  function* walk(
    dir = '',
    realRoot = realpathSync.native(root),
  ): Generator<{ rel: string; directory: boolean }> {
    let names: string[]
    try {
      names = readdirSync(abs(dir))
    } catch (e) {
      // A folder deleted since it was listed, or one this user cannot read.
      logger.error('folder', 'unreadable', { error: e as Error })
      return
    }
    for (const name of names) {
      const rel = join(dir, name)
      if (!within(realRoot, abs(rel))) continue
      let directory: boolean
      try {
        // Not the listing's own file types, which call a placeholder folder a link.
        directory = statSync(abs(rel)).isDirectory()
      } catch (e) {
        // A path deleted since it was listed, for one. Skipped, or it would end every pass.
        logger.error('folder', 'unreadable', { error: e as Error })
        continue
      }
      yield { rel, directory }
      if (directory) yield* walk(rel, realRoot)
    }
  }

  /**
   * Makes the entries what the folder's placeholders say, read from nothing
   * else. The entries change in one step at the end, since `answer` reads
   * them at any time, and the walk before it is paced.
   */
  async function load(): Promise<void> {
    const found = new Map<string, Entry>()
    for (const { rel, directory } of walk()) {
      await pace()
      const held = cloud.placeholder(abs(rel))
      if (!held) continue
      const { id, version, sent } = parseIdentity(held.identity)
      // A program's backup copy of a placeholder carries the same identity.
      if (found.has(id)) continue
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
  }

  /** Rebuilds the entries from the folder's placeholders and the daemon's list. */
  async function refresh(): Promise<string> {
    const link = detached
    early.clear()
    await load()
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
    // A daemon replaced part way, as by a reset, starts its list again from
    // the top, and the pages before it are another library's.
    if (link !== detached) throw new Error('The daemon changed while the folder was listed')
    // Before the list is applied: an item the library replaced with another
    // of the same name would otherwise find the old placeholder at its path,
    // not be created, and then see the old one removed.
    const listed = new Set(items.map((item) => item.id))
    library = anchorLibrary(anchor)
    linked = true
    await removeAll([...byId.values()].filter((entry) => !listed.has(entry.id)))
    await applyKeeping(items)
    // A file marked Always keep on this device whose fetch failed, as while
    // the daemon was down, is fetched now. No callback follows a failed
    // fetch, so without this it waits for its next close or change.
    for (const entry of [...byId.values()]) {
      await pace()
      // One file that cannot be settled yet does not fail the rebuild, which
      // would then run again and again without ever reading the change feed.
      await settle(entry).catch((e) =>
        logger.error('folder', 'settle_failed', { id: entry.id, error: e }),
      )
    }
    return anchor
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
   * leaves, and a folder with something left in it or with an item the
   * library still has, which is yet to move out.
   */
  async function remove(entry: Entry): Promise<void> {
    const dropped = withInside(entry).filter((inside) => inside.dropped)
    // Longest path first, so a folder comes after everything in it.
    for (const inside of dropped.sort((a, b) => b.rel.length - a.rel.length)) {
      await pace()
      const path = abs(inside.rel)
      // A folder goes only once no entry is left in it.
      const empty = !inside.directory || !under.has(key(inside.rel))
      if (!empty || (existsSync(path) && prune(cloud, root, path, library) !== 'removed')) continue
      byId.delete(inside.id)
      unplace(inside)
    }
  }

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
    switch (event.type) {
      case Callback.opened:
        opened.add(entry.id)
        return
      case Callback.closed:
        return settle(entry)
      case Callback.dehydrated:
        changed()
    }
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
      } else {
        // Handing a file's bytes back is a save, which is not sent yet.
        results[id] = hydrated(entry) ? 'failed' : 'not-hydrated'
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

  // The daemon can ask over the mount link, and Windows for a file's bytes,
  // before the first rebuild has its list. With no entries, a list would
  // answer that the folder holds nothing, a dehydrate that every file is
  // gone, and a read that its file has another version. Both wait for this.
  const first = inTurn(load).catch((e) => logger.error('folder', 'load_failed', { error: e }))

  /** A rebuild failed part way, with the entries reset, so the next page of changes rebuilds first. */
  let stale = false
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
    /** Acts on a path that changed. Settles once a dropped folder it is in has been tried again. */
    examine: (rel: string) => inTurn(() => examine(rel)).then(() => sweep),
    /** Applies one page of the daemon's change feed. */
    changes: (page: ProviderChanges) =>
      inTurn(async () => {
        if (stale) {
          await rebuild()
          changed()
        }
        // From a daemon whose link closed. The next rebuild lists it again.
        if (!linked) return
        const known = new Set(early.keys())
        for (const item of page.items) early.set(item.id, item)
        for (const id of page.deletedIds) early.delete(id)
        const items = [...early.values()]
        early.clear()
        await removeAll(page.deletedIds.flatMap((id) => byId.get(id) ?? []))
        await applyKeeping(items, known)
      }),
    /**
     * Acts on one callback from Windows. `dropped` stands for callbacks
     * Windows made and the queue lost, so everything is rebuilt. A read is
     * served out of turn: Windows gives it a minute, a rebuild can hold the
     * turn for longer, and serving one changes no entry.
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
