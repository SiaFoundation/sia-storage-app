import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { logger } from '@siastorage/logger'
import { openAgreedState, type Row, type AgreedState } from './agreedState'

const row = (id: string, over: Partial<Row> = {}): Row => ({
  id,
  parentId: null,
  name: `${id}.txt`,
  directory: false,
  version: 'v1',
  ref: '281474976710700',
  born: '17999999990000000',
  state: 'placed',
  ...over,
})

describe('the rows the folder keeps between runs', () => {
  let dir: string
  let agreed: AgreedState
  const path = () => join(dir, 'provider', 'mount.db')

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'provider-agreed-'))
    agreed = openAgreedState(path())
    agreed.adopt('library-1')
  })

  afterEach(() => {
    agreed.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads back what was written once the file is opened again', () => {
    agreed.write(row('a'))
    agreed.write(row('b', { state: 'pending' }))
    agreed.drop('a')
    agreed.close()

    agreed = openAgreedState(path())

    expect(agreed.all()).toEqual([row('b', { state: 'pending' })])
  })

  it('opens a file that is not a database as an empty one, and keeps what is written to it', () => {
    agreed.close()
    writeFileSync(path(), 'not a database, and longer than its header')

    agreed = openAgreedState(path())
    expect(agreed.all()).toEqual([])
    agreed.write(row('a'))
    agreed.close()
    agreed = openAgreedState(path())

    expect(agreed.all()).toEqual([row('a')])
  })

  it('holds the rows in memory for a damaged file that cannot be deleted', () => {
    agreed.close()
    writeFileSync(path(), 'not a database, and longer than its header')
    // A folder that refuses deletes fails the delete, as a file a virus
    // scanner or a backup holds open does on Windows.
    chmodSync(dirname(path()), 0o555)
    const error = spyOn(logger, 'error')

    try {
      agreed = openAgreedState(path())
      expect(agreed.all()).toEqual([])
      agreed.write(row('a'))
      expect(agreed.get('a')).toEqual(row('a'))
      expect(error.mock.calls.filter(([, event]) => event === 'open_failed')).toHaveLength(1)
    } finally {
      error.mockRestore()
      chmodSync(dirname(path()), 0o755)
    }
  })

  it('holds the rows in memory for a file another connection holds locked past the busy timeout, and keeps the rows in the file', () => {
    agreed.write(row('a'))
    agreed.close()
    const other = new Database(path())
    other.run('PRAGMA locking_mode = EXCLUSIVE')
    other.run('BEGIN EXCLUSIVE')
    other.run("INSERT INTO meta (key, value) VALUES ('held', 'held')")
    const error = spyOn(logger, 'error')

    try {
      agreed = openAgreedState(path())
      expect(agreed.all()).toEqual([])
      agreed.write(row('b'))
      expect(agreed.get('b')).toEqual(row('b'))
      expect(error.mock.calls.filter(([, event]) => event === 'open_failed')).toHaveLength(1)
    } finally {
      error.mockRestore()
      other.run('ROLLBACK')
      other.close()
    }
    agreed.close()
    agreed = openAgreedState(path())

    expect(agreed.all()).toEqual([row('a')])
  }, 15_000)

  /** Another connection holding the file's write lock, as a virus scanner or a backup can. */
  const lockFile = () => {
    const other = new Database(path())
    other.run('BEGIN IMMEDIATE')
    return () => {
      other.run('ROLLBACK')
      other.close()
    }
  }
  const timed = (act: () => void) => {
    const from = performance.now()
    act()
    return performance.now() - from
  }

  it('saves the writes of a batch a locked file refused with the next write that reaches it, the same writes included', async () => {
    agreed.close()
    agreed = openAgreedState(path(), { busyTimeoutMs: 50 })
    agreed.write(row('a'))
    const release = lockFile()
    try {
      await agreed.batch(async () => agreed.write(row('a', { version: 'v2' })))
    } finally {
      release()
    }
    agreed.write(row('a', { version: 'v2' }))
    agreed.close()

    agreed = openAgreedState(path())

    expect(agreed.all()).toEqual([row('a', { version: 'v2' })])
  })

  it('waits for a locked file at the first write it refuses, and again only once a write reaches it', () => {
    agreed.close()
    agreed = openAgreedState(path(), { busyTimeoutMs: 300 })
    let release = lockFile()
    try {
      expect(timed(() => agreed.write(row('a')))).toBeGreaterThanOrEqual(250)
      expect(timed(() => agreed.write(row('b')))).toBeLessThan(100)
    } finally {
      release()
    }
    agreed.write(row('c'))
    release = lockFile()
    try {
      expect(timed(() => agreed.write(row('d')))).toBeGreaterThanOrEqual(250)
    } finally {
      release()
    }
    agreed.close()

    agreed = openAgreedState(path())

    expect(
      agreed
        .all()
        .map((r) => r.id)
        .sort(),
    ).toEqual(['a', 'b', 'c', 'd'])
  })

  it('logs the first write the file refuses and keeps the row in memory', () => {
    agreed.close()
    const error = spyOn(logger, 'error')

    agreed.write(row('a'))
    agreed.write(row('b'))

    expect(agreed.get('a')).toEqual(row('a'))
    expect(agreed.get('b')).toEqual(row('b'))
    expect(error.mock.calls.filter(([, event]) => event === 'write_failed')).toHaveLength(1)
    error.mockRestore()
    agreed = openAgreedState(path())
  })

  it('commits what a batch wrote once it ends, and a pending row at once', async () => {
    await agreed.batch(async () => {
      agreed.write(row('a'))
      agreed.write(row('b', { state: 'pending' }))
      agreed.write(row('c'))
      // The pending row is on disk now, with what came before it.
      const now = openAgreedState(path())
      expect(
        now
          .all()
          .map((r) => r.id)
          .sort(),
      ).toEqual(['a', 'b'])
      now.close()
    })
    agreed.close()

    agreed = openAgreedState(path())

    expect(
      agreed
        .all()
        .map((r) => r.id)
        .sort(),
    ).toEqual(['a', 'b', 'c'])
  })

  it('keeps the rows for the run when the library they were written against cannot be read', () => {
    agreed.write(row('a'))
    const other = new Database(path())
    other.run('DROP TABLE meta')
    other.close()

    agreed.adopt('library-1')

    expect(agreed.all()).toEqual([row('a')])
  })

  it('keeps the rows when opened again for the library they were written against', () => {
    agreed.write(row('a'))
    agreed.close()

    agreed = openAgreedState(path())
    agreed.adopt('library-1')

    expect(agreed.all()).toEqual([row('a')])
  })

  it('drops every row when they were written against another library', () => {
    agreed.write(row('a'))
    agreed.adopt('library-1')
    expect(agreed.get('a')).toEqual(row('a'))

    agreed.adopt('library-2')

    expect(agreed.all()).toEqual([])
  })

  it('keeps the rows, the position and a batch sent of a file whose table has no deletedAt column, and writes deleted rows to it', () => {
    agreed.close()
    rmSync(path())
    const sent = { batch: { files: [], folders: [{ from: 'A', to: null, at: 5000 }] }, rows: [] }
    const old = new Database(path(), { create: true })
    old.run(`CREATE TABLE agreed (
      id TEXT PRIMARY KEY, parentId TEXT, name TEXT NOT NULL, directory INTEGER NOT NULL,
      version TEXT NOT NULL, ref TEXT NOT NULL, born TEXT NOT NULL, state TEXT NOT NULL)`)
    old.run('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const a = row('a')
    old.run('INSERT INTO agreed VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      a.id,
      a.parentId,
      a.name,
      0,
      a.version,
      a.ref,
      a.born,
      a.state,
    ])
    old.run("INSERT INTO meta VALUES ('library', ?)", [JSON.stringify('library-1')])
    old.run("INSERT INTO meta VALUES ('position', ?)", [
      JSON.stringify({ journal: '1', usn: '100' }),
    ])
    old.run("INSERT INTO meta VALUES ('sent', ?)", [JSON.stringify(sent)])
    old.close()

    agreed = openAgreedState(path())
    agreed.adopt('library-1')

    expect([agreed.all(), agreed.position(), agreed.sent()]).toEqual([
      [a],
      { journal: '1', usn: '100' },
      sent,
    ])
    agreed.markDeleted('a')
    agreed.close()
    agreed = openAgreedState(path())
    expect(agreed.deleted(a.ref)?.id).toBe('a')
  })

  it('reads back a deleted row by its reference number', () => {
    agreed.write(row('a', { state: 'deleted', deletedAt: 5000, ref: '9' }))
    agreed.close()

    agreed = openAgreedState(path())

    expect(agreed.deleted('9')?.id).toBe('a')
  })

  it('saves a journal position only together with the paths it skipped, so a write refused part way leaves the previous position, and a file that cannot take it at all leaves the run going', () => {
    agreed.savePosition({ journal: '1', usn: '100' }, ['old'])
    // Another connection makes the file refuse the skipped paths, as a stop
    // between the two writes would leave them unwritten.
    const other = new Database(path())
    other.run(
      "CREATE TRIGGER refuse_skipped BEFORE INSERT ON meta WHEN NEW.key = 'skipped' BEGIN SELECT RAISE(ABORT, 'refused'); END",
    )
    other.close()

    agreed.savePosition({ journal: '1', usn: '200' }, ['new'])
    agreed.close()
    agreed = openAgreedState(path())

    expect([agreed.position(), agreed.skipped()]).toEqual([{ journal: '1', usn: '100' }, ['old']])
    const dropped = new Database(path())
    dropped.run('DROP TABLE meta')
    dropped.close()
    // A read after the drop has this connection load the schema without the table.
    expect(agreed.position()).toBeNull()
    expect(() => agreed.savePosition({ journal: '1', usn: '300' }, [])).not.toThrow()
  })

  it('keeps the root, the position, a batch sent and a file being sent beside the rows, and drops them with the rows', () => {
    const sent = { batch: { files: [], folders: [{ from: 'A', to: null, at: 5000 }] }, rows: [] }
    const savedPut = { ref: '7', born: '1', path: 'Docs/a.txt', at: 5000, size: 12, version: 'v2' }
    agreed.setRootRef('42')
    agreed.savePosition({ journal: '1', usn: '100' }, [])
    agreed.setSent(sent)
    agreed.setSavedPut(savedPut)
    agreed.close()
    agreed = openAgreedState(path())

    expect([agreed.rootRef(), agreed.position(), agreed.sent(), agreed.savedPut()]).toEqual([
      '42',
      { journal: '1', usn: '100' },
      sent,
      savedPut,
    ])
    agreed.setSent(null)
    expect(agreed.sent()).toBeNull()

    agreed.clear()
    expect([agreed.rootRef(), agreed.position(), agreed.savedPut()]).toEqual(['', null, null])
  })
})
