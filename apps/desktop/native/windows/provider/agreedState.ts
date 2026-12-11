/*
 * What the File Explorer folder and the library last agreed on, kept between
 * runs of the provider.
 *
 * A rebuild sees the folder and the library as they are now. Without a third
 * record it cannot tell a file renamed here from one renamed on another
 * device, or a file deleted here from one the library has and the folder
 * never got. Each row holds an item's parent, name and, for a file, content
 * version as they were when both sides last matched. It also holds the
 * item's NTFS reference number, which a rename, a move and a trip through
 * the Recycle Bin keep, so the change journal's records, which name a file
 * by that number alone, match the item, and its creation time, which a
 * program that saves a file by putting a new one in its place carries over
 * to the new file.
 *
 * A row is written only once both sides agree: after the provider places an
 * item or applies a library change, or after the daemon accepts a change made
 * in the folder. A crash between the two leaves the earlier row, and the next
 * start finds the change again. A missing row says nothing about an item,
 * which is how an item left out of the folder is never taken for a delete.
 *
 * The rows are a SQLite file in the data directory, one per folder, which
 * signing out deletes with the rest. A write that fails is logged and the
 * row is kept in memory, so the folder goes on, and the write goes again
 * with the next one. A row still not written when the provider stops leaves
 * the earlier one, as a crash does. A file that cannot be opened is the same
 * for the whole run (`open`).
 *
 * Beside the rows the file holds settings (`Settings`): the id of the
 * library they were written against.
 *
 * The library keeps its own records of change, which `packages/core/AGENTS.md`
 * lists. This file is the only one kept on the folder's side.
 */
import { Database } from 'bun:sqlite'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { logger } from '@siastorage/logger'

export type Row = {
  id: string
  /** The library id of the folder holding the item, null at the top of the folder. */
  parentId: string | null
  name: string
  directory: boolean
  /** The content version of a file. Empty for a folder. */
  version: string
  /** The NTFS reference number of the file or folder, as a decimal string. Empty where it was not read. */
  ref: string
  /** Its creation time in 100 ns ticks since 1970, as a decimal string. Empty where it was not read. */
  born: string
  /**
   * `pending` while a new item's placeholder is being made, so a crash in
   * between does not read as a delete made here.
   */
  state: 'pending' | 'placed'
}

/**
 * The values kept beside the rows, one row each in the `meta` table by key,
 * stored as JSON. Every one but `library` describes the rows, and goes with
 * them when they are dropped.
 */
type Settings = {
  library: string
}

export type AgreedState = {
  /**
   * Makes the rows those of `library`, by `anchorLibrary`, dropping every
   * row when they were written against another, as after a reset, and
   * keeping them for the run when the library they were written against
   * cannot be read.
   */
  adopt(library: string): void
  get(id: string): Row | undefined
  all(): Row[]
  /** Writes a row, unless it already holds exactly that. */
  write(row: Row): void
  drop(id: string): void
  /**
   * Runs `act` with the writes it makes held, and commits them together when
   * it ends, in one transaction rather than one each. A `pending` row is
   * committed at once, with what was held before it, since it has to be on
   * disk before the placeholder it stands for is made.
   */
  batch<T>(act: () => Promise<T>): Promise<T>
  close(): void
}

type Stored = {
  id: string
  parentId: string | null
  name: string
  directory: number
  version: string
  ref: string
  born: string
  state: Row['state']
}

/**
 * How long a write waits for a lock another process holds. The provider is
 * the only process that opens the file, but a virus scanner or a backup can
 * hold it a moment, which would otherwise fail a write at once.
 */
const BUSY_TIMEOUT_MS = 5000

/** Sets up the agreed-state file `db` and reads every row in it. Throws for a file that is not a database. */
function prepare(db: Database, busyTimeoutMs: number): Stored[] {
  db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
  // The rows are rewritten one at a time as items are placed, which in the
  // default journal syncs the disk for each. Losing the last few to a power
  // cut only makes the next rebuild find those changes again.
  db.run('PRAGMA journal_mode = WAL')
  db.run('PRAGMA synchronous = NORMAL')
  db.run(`CREATE TABLE IF NOT EXISTS agreed (
    id TEXT PRIMARY KEY,
    parentId TEXT,
    name TEXT NOT NULL,
    directory INTEGER NOT NULL,
    version TEXT NOT NULL,
    ref TEXT NOT NULL,
    born TEXT NOT NULL,
    state TEXT NOT NULL
  )`)
  // The settings, each a JSON value by its key in `Settings`.
  db.run('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  return db
    .query<Stored, []>(
      'SELECT id, parentId, name, directory, version, ref, born, state FROM agreed',
    )
    .all()
}

/**
 * The agreed-state file at `path` and what it holds. One SQLite reports as not a
 * database or as corrupt, as one a crash or a disk error damaged, is deleted
 * with its journal and made again. The rows then start empty, and every item
 * takes the library's side at the next rebuild, as one placed before the rows
 * were kept does. Any other failure, as a lock held past the busy timeout, a
 * full disk or a folder it cannot write, is logged and the file kept, since
 * the rows in it can still be good, and the rows are held in memory for this
 * run, starting empty, as are the damaged file's when it cannot be deleted.
 * No failure here is thrown, since a thrown one would stop the provider
 * before it registers the folder, and leave File Explorer with no folder.
 */
function open(path: string, busyTimeoutMs: number): { db: Database; stored: Stored[] } {
  const attempt = () => {
    mkdirSync(dirname(path), { recursive: true })
    const db = new Database(path, { create: true })
    try {
      return { db, stored: prepare(db, busyTimeoutMs) }
    } catch (e) {
      db.close()
      throw e
    }
  }
  const inMemory = (e: unknown) => {
    logger.error('agreedState', 'open_failed', { path, error: e as Error })
    const db = new Database(':memory:')
    return { db, stored: prepare(db, busyTimeoutMs) }
  }
  try {
    return attempt()
  } catch (e) {
    const { code } = e as { code?: string }
    if (code !== 'SQLITE_NOTADB' && !code?.startsWith('SQLITE_CORRUPT')) return inMemory(e)
    logger.error('agreedState', 'unreadable', { path, error: e as Error })
  }
  // The delete sits inside the fallback with the second open, since a file
  // a virus scanner or a backup holds open fails it on Windows with EBUSY.
  try {
    for (const end of ['', '-wal', '-shm']) rmSync(path + end, { force: true })
    return attempt()
  } catch (e) {
    return inMemory(e)
  }
}

/**
 * Opens the rows at `path`, creating the file. They are read whole into
 * memory, since a rebuild reads every one and most writes repeat a row as
 * it is. `busyTimeoutMs` is for tests, which hold the file locked.
 */
export function openAgreedState(
  path: string,
  { busyTimeoutMs = BUSY_TIMEOUT_MS }: { busyTimeoutMs?: number } = {},
): AgreedState {
  const { db, stored } = open(path, busyTimeoutMs)
  const rows = new Map<string, Row>()
  for (const r of stored) rows.set(r.id, { ...r, directory: r.directory === 1 })

  let failing = false
  /**
   * Runs a write, logging the first that fails after one that did not. A
   * write waits for a lock with the whole run stopped, since bun:sqlite is
   * synchronous, so after a failure the next ones fail at once rather than
   * each waiting the busy timeout again, until one reaches the file.
   */
  const attempt = (act: () => void): boolean => {
    try {
      act()
    } catch (e) {
      if (!failing) {
        logger.error('agreedState', 'write_failed', { path, error: e as Error })
        try {
          db.run('PRAGMA busy_timeout = 0')
        } catch {}
      }
      failing = true
      return false
    }
    if (failing) {
      failing = false
      // After `close` the connection is gone, and there is nothing to restore.
      try {
        db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
      } catch {}
    }
    return true
  }
  const insertRow = db.query(
    `INSERT OR REPLACE INTO agreed
       (id, parentId, name, directory, version, ref, born, state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const remove = db.query('DELETE FROM agreed WHERE id = ?')
  const store = (row: Row) =>
    insertRow.run(
      row.id,
      row.parentId,
      row.name,
      row.directory ? 1 : 0,
      row.version,
      row.ref,
      row.born,
      row.state,
    )
  const erase = (id: string) => remove.run(id)
  /**
   * Writes not on disk yet, by id, null for a row dropped: those a batch
   * holds, and those the file refused, which go with the next write that
   * reaches it. `rows` already has them, so the same write made again
   * changes nothing there and would otherwise never be saved.
   */
  const unsaved = new Map<string, Row | null>()
  let batching = false
  const commit = () => {
    if (unsaved.size === 0) return
    const writes = [...unsaved]
    const saved = attempt(() =>
      db.transaction(() => {
        for (const [id, row] of writes) {
          if (row) store(row)
          else erase(id)
        }
      })(),
    )
    if (saved) unsaved.clear()
  }
  const same = (a: Row, b: Row) =>
    a.parentId === b.parentId &&
    a.name === b.name &&
    a.directory === b.directory &&
    a.version === b.version &&
    a.ref === b.ref &&
    a.born === b.born &&
    a.state === b.state
  /**
   * Drops every row and every setting but the library, and names `library`
   * as the one they are written against. Every other setting describes the
   * rows, so one left behind would describe rows that are gone.
   */
  const dropAll = (library: string) => {
    unsaved.clear()
    attempt(() =>
      db.transaction(() => {
        db.run('DELETE FROM agreed')
        db.run("DELETE FROM meta WHERE key <> 'library'")
        db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('library', ?)", [
          JSON.stringify(library),
        ])
      })(),
    )
    rows.clear()
  }

  /**
   * The setting `key`, null where none is stored or what is stored is not
   * JSON, and undefined where the file cannot be read.
   */
  const readSetting = <K extends keyof Settings>(key: K): Settings[K] | null | undefined => {
    let value: string | null | undefined
    attempt(() => {
      value =
        db.query<{ value: string }, [string]>('SELECT value FROM meta WHERE key = ?').get(key)
          ?.value ?? null
    })
    if (value === undefined || value === null) return value
    try {
      return JSON.parse(value) as Settings[K]
    } catch {
      return null
    }
  }

  const self: AgreedState = {
    adopt(library) {
      const was = readSetting('library')
      // Rows whose library cannot be read are kept for the run. Dropped as
      // another library's, every change made here while the provider was not
      // running would take the library's side, and kept, an item the library
      // no longer lists still does.
      if (was !== undefined && was !== library) dropAll(library)
    },
    get: (id) => rows.get(id),
    all: () => [...rows.values()],
    write(row) {
      const before = rows.get(row.id)
      if (before && same(before, row)) return
      rows.set(row.id, { ...row })
      unsaved.set(row.id, { ...row })
      if (!batching || row.state === 'pending') commit()
    },
    drop(id) {
      if (!rows.delete(id)) return
      unsaved.set(id, null)
      if (!batching) commit()
    },
    async batch(act) {
      if (batching) return act()
      batching = true
      try {
        return await act()
      } finally {
        batching = false
        commit()
      }
    },
    close() {
      commit()
      attempt(() => db.close())
    },
  }
  return self
}
