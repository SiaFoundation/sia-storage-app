import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

  it('keeps the root, the position, a batch sent and a file being sent beside the rows, and drops them with the rows', () => {
    const sent = { batch: { files: [], folders: [{ from: 'A', to: null, at: 5000 }] }, rows: [] }
    const savedPut = { ref: '7', born: '1', path: 'Docs/a.txt', at: 5000, size: 12, version: 'v2' }
    agreed.setRootRef('42')
    agreed.savePosition({ journal: '1', usn: '100' })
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
