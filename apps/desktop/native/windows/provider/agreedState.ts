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
 * library they were written against, the change journal position they are
 * written up to with the paths it skipped, the paths that held the
 * position back at the last start, which `folder.ts` saves, and the sync
 * root's reference
 * number, the batch sent to the daemon and not answered yet and the file
 * whose bytes were being sent, which `missedChanges.ts` saves.
 *
 * The library keeps its own records of change, which `packages/core/AGENTS.md`
 * lists. This file is the only one kept on the folder's side.
 */
import { Database } from 'bun:sqlite'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ProviderBatch } from '@siastorage/core/types'
import { logger } from '@siastorage/logger'
import type { JournalPosition } from './journal'

/**
 * A batch sent to the daemon and not answered yet, with where each row it
 * changes ends up, by path from the top of the folder, or null for a delete,
 * and the reference number and creation time of a file that took the place
 * of the row's.
 */
export type SentBatch = {
  batch: ProviderBatch
  rows: { id: string; to: string | null; ref?: string; born?: string }[]
}

/**
 * A file whose bytes are being sent: its reference number and creation time,
 * and the path, time, size and content version sent.
 */
export type SavedPut = {
  ref: string
  born: string
  path: string
  at: number
  size: number
  version: string
}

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
   * between does not read as a delete made here. `deleted` for an item whose
   * delete the daemon took, kept so that it is known by its reference number
   * if it is put back from the Recycle Bin.
   */
  state: 'pending' | 'placed' | 'deleted'
  /** When a `deleted` row's delete was taken, in milliseconds since 1970. */
  deletedAt?: number
}

/**
 * The values kept beside the rows, one row each in the `meta` table by key,
 * stored as JSON. Every one but `library` describes the rows, and goes with
 * them when they are dropped.
 */
type Settings = {
  library: string
  position: JournalPosition
  skipped: string[]
  waiting: string[]
  root: string
  sent: SentBatch
  savedPut: SavedPut
}

/** A row's path from the top, with '/', or undefined where a folder above has no row or loops. */
export function rowPaths(rows: Row[]): (row: Row) => string | undefined {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const paths = new Map<string, string | undefined>()
  const pathOf = (row: Row): string | undefined => {
    if (row.parentId === null) return row.name
    if (!paths.has(row.id)) {
      paths.set(row.id, undefined)
      const parent = byId.get(row.parentId)
      const dir = parent && pathOf(parent)
      paths.set(row.id, dir === undefined ? undefined : `${dir}/${row.name}`)
    }
    return paths.get(row.id)
  }
  return pathOf
}

export type AgreedState = {
  /**
   * Makes the rows those of `library`, by `anchorLibrary`, dropping every
   * row when they were written against another, as after a reset, and
   * keeping them for the run when the library they were written against
   * cannot be read.
   */
  adopt(library: string): void
  /** Drops every row and what is kept beside them, keeping the library they name. */
  clear(): void
  get(id: string): Row | undefined
  /** The `deleted` row with the reference number `ref`. */
  deleted(ref: string): Row | undefined
  all(): Row[]
  /** Writes a row, unless it already holds exactly that. */
  write(row: Row): void
  drop(id: string): void
  /**
   * Keeps the row of an item whose delete the daemon took as `deleted`, so
   * an item put back from the Recycle Bin is known by its reference number.
   * A row with no reference number is dropped.
   */
  markDeleted(id: string): void
  /** The position saved by `savePosition`, or null where none was, or it was dropped with the rows. */
  position(): JournalPosition | null
  /**
   * Saves `position`, after the rows a batch holds, since it says they are
   * written, with the paths, with '/', whose changes it may not cover: those
   * that could not be read then and the files whose put failed.
   */
  savePosition(position: JournalPosition, skipped: string[]): void
  /**
   * The paths saved with the position. The journal past the position does
   * not list a change made under one of them before it was saved.
   */
  skipped(): string[]
  /**
   * The paths, with '/', that held the position back at the last start that
   * finished, as `savePosition` takes them, [] where none was saved.
   */
  waiting(): string[]
  setWaiting(paths: string[]): void
  /**
   * The sync root's reference number when the rows were written, '' where
   * none was saved. A root made again is a folder these rows say nothing of.
   */
  rootRef(): string
  setRootRef(ref: string): void
  /** The batch sent and not answered yet, which the next start sends again before it reads the rows. */
  sent(): SentBatch | null
  /** Saves the batch about to be sent, or drops it once it is answered and its rows written. */
  setSent(batch: SentBatch | null): void
  /** The file whose bytes were being sent, which the next start settles against the library. */
  savedPut(): SavedPut | null
  /** Saves the file whose bytes are about to be sent, or drops it once its row is written. */
  setSavedPut(put: SavedPut | null): void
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
  deletedAt: number | null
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
    state TEXT NOT NULL,
    deletedAt INTEGER
  )`)
  // A file written before deleted rows were kept has a table with no
  // deletedAt, which CREATE TABLE IF NOT EXISTS leaves as it is.
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(agreed)').all()
  if (!columns.some((c) => c.name === 'deletedAt')) {
    db.run('ALTER TABLE agreed ADD COLUMN deletedAt INTEGER')
  }
  // The settings, each a JSON value by its key in `Settings`.
  db.run('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  return db
    .query<Stored, []>(
      'SELECT id, parentId, name, directory, version, ref, born, state, deletedAt FROM agreed',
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
  /** The ids of `deleted` rows by reference number. */
  const deletedByRef = new Map<string, string>()
  const index = (row: Row) => {
    rows.set(row.id, row)
    if (row.state === 'deleted') deletedByRef.set(row.ref, row.id)
  }
  const unindex = (id: string) => {
    const row = rows.get(id)
    if (row && deletedByRef.get(row.ref) === id) deletedByRef.delete(row.ref)
    return rows.delete(id)
  }
  for (const { deletedAt, ...r } of stored) {
    index({ ...r, directory: r.directory === 1, ...(deletedAt !== null && { deletedAt }) })
  }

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
       (id, parentId, name, directory, version, ref, born, state, deletedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      row.deletedAt ?? null,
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
    a.state === b.state &&
    a.deletedAt === b.deletedAt
  /**
   * Drops every row and every setting but the library, and names `library`
   * as the one they are written against where given. Every other setting
   * describes the rows, so one left behind would describe rows that are gone.
   */
  const dropAll = (library?: string) => {
    unsaved.clear()
    attempt(() =>
      db.transaction(() => {
        db.run('DELETE FROM agreed')
        db.run("DELETE FROM meta WHERE key <> 'library'")
        if (library !== undefined) {
          db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('library', ?)", [
            JSON.stringify(library),
          ])
        }
      })(),
    )
    rows.clear()
    deletedByRef.clear()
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
  /** Writes the setting `key`, or deletes it for null. */
  const writeSetting = <K extends keyof Settings>(key: K, value: Settings[K] | null) =>
    attempt(() =>
      value === null
        ? db.run('DELETE FROM meta WHERE key = ?', [key])
        : db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
            key,
            JSON.stringify(value),
          ]),
    )

  const self: AgreedState = {
    adopt(library) {
      const was = readSetting('library')
      // Rows whose library cannot be read are kept for the run. Dropped as
      // another library's, every change made here while the provider was not
      // running would take the library's side, and kept, an item the library
      // no longer lists still does.
      if (was !== undefined && was !== library) dropAll(library)
    },
    clear: () => dropAll(),
    position: () => readSetting('position') ?? null,
    savePosition(position, skipped) {
      commit()
      // One transaction, since a position saved without its skipped paths
      // would have the next start read past changes made under them.
      attempt(() => {
        const put = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
        db.transaction(() => {
          put.run('position', JSON.stringify(position))
          put.run('skipped', JSON.stringify(skipped))
        })()
      })
    },
    skipped: () => readSetting('skipped') ?? [],
    waiting: () => readSetting('waiting') ?? [],
    setWaiting: (paths) => writeSetting('waiting', paths),
    rootRef: () => readSetting('root') ?? '',
    setRootRef: (ref) => writeSetting('root', ref),
    sent: () => readSetting('sent') ?? null,
    setSent(batch) {
      commit()
      writeSetting('sent', batch)
    },
    savedPut: () => readSetting('savedPut') ?? null,
    setSavedPut: (put) => writeSetting('savedPut', put),
    get: (id) => rows.get(id),
    deleted(ref) {
      const id = deletedByRef.get(ref)
      return id === undefined ? undefined : rows.get(id)
    },
    all: () => [...rows.values()],
    write(row) {
      const before = rows.get(row.id)
      if (before && same(before, row)) return
      unindex(row.id)
      index({ ...row })
      unsaved.set(row.id, { ...row })
      if (!batching || row.state === 'pending') commit()
    },
    markDeleted(id) {
      const row = rows.get(id)
      if (!row?.ref) return self.drop(id)
      self.write({ ...row, state: 'deleted', deletedAt: Date.now() })
    },
    drop(id) {
      if (!unindex(id)) return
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
