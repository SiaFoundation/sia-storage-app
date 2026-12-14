/*
 * Taking the File Explorer folder down when the user signs out. Three kinds
 * of file are in the folder then. The library's files go. Files whose bytes
 * the library may not keep stay: one the daemon was never sent, and one
 * holding a version that has not uploaded, even where the daemon has its bytes,
 * since the daemon's copy may not outlive the account. Library files Windows
 * will not delete yet go later. Windows refuses for as long as a program has one
 * open, and for reasons that may never end, such as permissions the user
 * changed. The app can also be killed at any step.
 *
 * So the teardown is written down in the folder before anything in it is
 * deleted, and each step can run again. While the folder is the app's sync
 * root, which `prune` needs to tell a placeholder from a plain file, `prune`
 * deletes the library's files, and the record lists each one Windows refused,
 * with its signature. The sync root is then unregistered. From then on each
 * listed file is deleted once Windows lets go of it, unless it changed since,
 * which makes what it holds the user's. The folder is deleted once nothing
 * else is in it. Otherwise it moves to `<folder> (not uploaded)` beside it, as
 * macOS moves what it keeps of a removed Finder folder, which frees the name
 * for the next sign-in. The record goes with it while a listed file is still
 * there, and later calls go on deleting those files there.
 *
 * `serve` and `remove` both go on with a recorded teardown before anything
 * else, so a folder is never served again once its teardown began. A folder
 * with no record that is not the app's sync root is the user's own and is
 * left alone. Asking whether it is the app's sync root runs PowerShell, which
 * a PC can block. A missing or empty folder has nothing of the library to
 * delete, so it is settled whatever the answer, which is asked only to
 * unregister it, and an empty one it unregisters is deleted. The record is
 * in the folder, not the data directory, since signing out deletes what the
 * data directory holds. A file or folder
 * of the user's by the record's name lacks the record's key, so it is never
 * read as a teardown, and sign-out moves it aside within the folder before
 * writing the record, since Windows will not rename a file over a folder.
 */
import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { logger } from '@siastorage/logger'
import { signature, TEARDOWN_RECORD } from './folder'

/** The calls on the folder's sync root, which work only on Windows. */
export interface SyncRoot {
  registered(): boolean
  /** Deletes the library's files, as `prune` does, adding each one Windows refused to `busy`. */
  prune(busy: string[]): void
  unregister(): void
}

/** The library files still to delete, by path in the folder, each with its signature when it was listed. */
type Listed = Record<string, string>

const recordOf = (folder: string) => join(folder, TEARDOWN_RECORD)

/** The record's one key, which tells it from a file of the user's by its name. */
const KEY = 'siaStorageTeardown'

/**
 * The teardown recorded in `folder`, or null. Anything at the record's name
 * that `write` did not leave there is the user's, whether text that is not
 * JSON or lacks the key, a folder, or a library file whose bytes were freed,
 * which no provider is connected yet to fetch. A record of the app's that
 * Windows will not let this open, as antivirus scanning it can, also reads as
 * none, and a later start finishes its teardown.
 */
function read(folder: string): Listed | null {
  if (!existsSync(recordOf(folder))) return null
  try {
    const listed = JSON.parse(readFileSync(recordOf(folder), 'utf8'))?.[KEY]
    return listed && typeof listed === 'object' ? listed : null
  } catch {
    return null
  }
}

/**
 * Writes the record beside the folder and renames it into place. A record cut
 * short by a kill would read as a file of the user's, and once the teardown
 * had unregistered the sync root, the next start would take the folder for the
 * user's own and never finish it. A kill between the two calls leaves only the
 * file beside the folder, which the next write replaces.
 */
function write(folder: string, listed: Listed): void {
  const next = join(dirname(folder), `.${basename(folder)}.teardown`)
  writeFileSync(next, JSON.stringify({ [KEY]: listed }))
  renameSync(next, recordOf(folder))
}

/**
 * Deletes each listed file Windows now lets go of, then the empty folders
 * left, and records what is still listed. Answers whether anything is.
 */
function clear(folder: string, listed: Listed): boolean {
  for (const [rel, before] of Object.entries(listed)) {
    const path = join(folder, rel)
    try {
      // A file changed since holds what the program that had it open wrote.
      if (existsSync(path) && signature(path) === before) rmSync(path)
      delete listed[rel]
    } catch {
      // Still refused, and tried again by the next call.
    }
  }
  removeEmpty(folder)
  write(folder, listed)
  return Object.keys(listed).length > 0
}

/** Deletes the empty folders inside `folder`, deepest first. One Windows refuses, such as a terminal's, stays. */
function removeEmpty(folder: string): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(folder, { withFileTypes: true })
  } catch {
    // One this user cannot list stays, with whatever is in it.
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const path = join(folder, entry.name)
    removeEmpty(path)
    try {
      rmdirSync(path)
    } catch {
      // Not empty, or refused.
    }
  }
}

/**
 * `signature` of a file to delete later, or nothing where Windows will not
 * say, as for a file already being deleted. Nothing matches no later
 * signature, so such a file is kept unless it goes by itself.
 */
function signatureOf(path: string): string {
  try {
    return signature(path)
  } catch {
    return ''
  }
}

/** Moves what is at `path` to the first free name beside it, and answers that path. */
function setAside(path: string): string {
  for (let n = 1; ; n++) {
    const aside = `${path} (not uploaded${n === 1 ? '' : ` ${n}`})`
    if (existsSync(aside)) continue
    renameSync(path, aside)
    return aside
  }
}

/** Goes on deleting what earlier teardowns listed in the folders they moved aside. */
function clearAside(root: string): void {
  const prefix = `${basename(root)} (not uploaded`
  for (const name of readdirSync(dirname(root))) {
    if (!name.startsWith(prefix)) continue
    const folder = join(dirname(root), name)
    try {
      const listed = read(folder)
      if (!listed || clear(folder, listed)) continue
      rmSync(recordOf(folder))
      try {
        rmdirSync(folder)
      } catch {
        // Holds files the daemon was never sent.
      }
    } catch (e) {
      // A record Windows will not let this rewrite or delete, as one whose
      // permissions the user changed, is tried again next time and holds up
      // neither serving nor sign-out.
      logger.error('provider', 'clear_aside_failed', { folder, error: e as Error })
    }
  }
}

/** Tries to delete the empty folder at `root` this many times, this far apart. */
const RMDIR_TRIES = 8
const RMDIR_WAIT_MS = 250

/**
 * Deletes the empty folder at `root` once its sync root is unregistered.
 * Windows can refuse that briefly while it lets go of the sync root, and with
 * no record left nothing deletes the folder later, so it is tried for up to
 * 1.75 seconds. Nothing is printed meanwhile, and the app ends a removal that
 * stays quiet for its limit, which sim cuts to 3 seconds. A terminal in the
 * folder refuses it for good, and `serve` takes an empty folder as it is.
 */
function removeRoot(root: string): void {
  for (let n = 1; ; n++) {
    try {
      rmdirSync(root)
      return
    } catch {
      if (n === RMDIR_TRIES) return
      Bun.sleepSync(RMDIR_WAIT_MS)
    }
  }
}

/** Goes on after the sync root is unregistered, as the header says. */
function finish(root: string, listed: Listed): 'done' | 'pending' {
  const left = clear(root, listed)
  if (!left && readdirSync(root).every((name) => name === TEARDOWN_RECORD)) {
    rmSync(recordOf(root))
    removeRoot(root)
    return 'done'
  }
  let aside: string
  try {
    aside = setAside(root)
  } catch (e) {
    // A program has a file in it open. The record stays for the next call.
    logger.error('provider', 'set_aside_failed', { root, error: e as Error })
    return 'pending'
  }
  if (!left) rmSync(recordOf(aside))
  logger.info('provider', 'set_aside', { root, aside, stillToDelete: Object.keys(listed).length })
  return 'done'
}

/**
 * Takes the folder at `root` down, or with `begin` false only goes on with a
 * teardown begun earlier. Answers `pending` while the folder is still at its
 * name, which a later call tries again, and `foreign` for a folder that is
 * not the app's.
 */
export function teardown(
  root: string,
  sync: SyncRoot,
  begin = true,
): 'done' | 'pending' | 'foreign' {
  if (existsSync(dirname(root))) clearAside(root)
  const recorded = existsSync(root) ? read(root) : null
  if (!begin && !recorded) return 'done'
  if (!existsSync(root) || readdirSync(root).every((name) => name === TEARDOWN_RECORD)) {
    let unregistered = false
    try {
      if (sync.registered()) {
        sync.unregister()
        unregistered = true
      }
    } catch (e) {
      // Left registered over no files, which the next start registers again.
      logger.error('provider', 'unregister_failed', { root, error: e as Error })
    }
    if (recorded) finish(root, recorded)
    else if (unregistered) {
      // An account with no files leaves its sync root empty and writes no
      // record. An empty folder that was not registered may be the user's.
      removeRoot(root)
    }
    return 'done'
  }
  const registered = sync.registered()
  const listed = recorded ?? (registered ? {} : null)
  if (!listed) return 'foreign'
  if (registered) {
    if (!recorded && existsSync(recordOf(root))) setAside(recordOf(root))
    // Before anything is deleted, so that a kill from here on leaves a
    // folder `serve` finishes taking down rather than serves.
    write(root, listed)
    const busy: string[] = []
    sync.prune(busy)
    for (const path of busy) listed[relative(root, path)] = signatureOf(path)
    write(root, listed)
    sync.unregister()
  }
  return finish(root, listed)
}
