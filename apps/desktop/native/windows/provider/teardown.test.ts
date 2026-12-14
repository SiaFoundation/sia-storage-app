import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { TEARDOWN_RECORD } from './folder'
import { type SyncRoot, teardown } from './teardown'

describe('taking the folder down', () => {
  let base: string
  let registered: boolean
  /** Library files in the folder, which the stand-in for `prune` deletes. */
  let library: string[]
  const root = () => join(base, 'Sia Storage')
  const at = (rel: string) => join(root(), rel)
  const sync: SyncRoot = {
    registered: () => registered,
    prune: (busy) => {
      for (const rel of library) {
        try {
          fs.rmSync(at(rel))
        } catch {
          busy.push(at(rel))
        }
      }
    },
    unregister: () => {
      registered = false
    },
  }
  const put = (path: string, text = 'bytes') => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  /**
   * Has Windows refuse each call named on the file `name`, wherever the
   * folder is, and on the folder, while `on` holds, as it does while a
   * program has the file open.
   */
  const refuse = (name: string, ...calls: ('rmSync' | 'renameSync')[]) => {
    const refusing = { on: true }
    for (const call of calls) {
      const real = fs[call] as (...args: unknown[]) => void
      spyOn(fs, call).mockImplementation(((first: string, ...rest: unknown[]) => {
        if (refusing.on && (first.endsWith(`${sep}${name}`) || first === root())) {
          throw Object.assign(new Error('The file is in use'), { code: 'EBUSY' })
        }
        return real(first, ...rest)
      }) as never)
    }
    return refusing
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'teardown-'))
    registered = true
    library = ['a.txt', 'docs/b.txt']
    for (const rel of library) put(at(rel))
  })

  afterEach(() => {
    for (const call of ['rmSync', 'renameSync'] as const)
      (fs[call] as { mockRestore?: () => void }).mockRestore?.()
    rmSync(base, { recursive: true, force: true })
  })

  it.each([
    { name: 'deletes a folder holding only library files', kept: [], before: [], after: [] },
    {
      name: 'moves a file never sent aside with the folder',
      kept: ['docs/never sent.txt'],
      before: [],
      after: ['Sia Storage (not uploaded)'],
    },
    {
      name: 'moves a file never sent aside to the first free name',
      kept: ['never sent.txt'],
      before: ['Sia Storage (not uploaded)'],
      after: ['Sia Storage (not uploaded)', 'Sia Storage (not uploaded 2)'],
    },
  ])('$name, and unregisters it', ({ kept, before, after }) => {
    for (const rel of kept) put(at(rel), 'kept')
    for (const name of before) mkdirSync(join(base, name))

    expect(teardown(root(), sync)).toBe('done')

    expect(registered).toBe(false)
    expect(readdirSync(base).sort()).toEqual([...after].sort())
    const aside = join(base, after.at(-1) ?? '')
    for (const rel of kept) expect(readFileSync(join(aside, rel), 'utf8')).toBe('kept')
    if (kept.length > 0) expect(readdirSync(aside)).not.toContain(TEARDOWN_RECORD)
  })

  it.each([
    { name: 'at the next sign-out', begin: true },
    { name: 'when the folder is next served', begin: false },
  ])(
    'leaves a library file a program has open at its name, and deletes it once the program lets go, $name',
    ({ begin }) => {
      put(at('never sent.txt'), 'kept')
      const program = refuse('a.txt', 'rmSync', 'renameSync')

      expect(teardown(root(), sync)).toBe('pending')
      expect(registered).toBe(false)
      expect(existsSync(at('a.txt'))).toBe(true)
      expect(teardown(root(), sync, begin)).toBe('pending')

      program.on = false
      expect(teardown(root(), sync, begin)).toBe('done')
      expect(readdirSync(base)).toEqual(['Sia Storage (not uploaded)'])
      expect(readdirSync(join(base, 'Sia Storage (not uploaded)'))).toEqual(['never sent.txt'])
    },
  )

  it('frees the name past a library file Windows goes on refusing, and deletes it from the folder it moved to once it can', () => {
    const refusal = refuse('a.txt', 'rmSync')

    expect(teardown(root(), sync)).toBe('done')
    expect(readdirSync(base)).toEqual(['Sia Storage (not uploaded)'])
    expect(teardown(root(), sync, false)).toBe('done')
    expect(existsSync(join(base, 'Sia Storage (not uploaded)', 'a.txt'))).toBe(true)

    refusal.on = false
    teardown(root(), sync, false)
    expect(readdirSync(base)).toEqual([])
  })

  it('moves a folder holding one this user cannot list aside, rather than fail', () => {
    put(at('locked/note.txt'), 'kept')
    const real = fs.readdirSync
    const listing = spyOn(fs, 'readdirSync').mockImplementation(((path: string, opts?: never) => {
      if (path === at('locked'))
        throw Object.assign(new Error('Access is denied'), { code: 'EACCES' })
      return real(path, opts)
    }) as typeof fs.readdirSync)

    try {
      expect(teardown(root(), sync)).toBe('done')
    } finally {
      listing.mockRestore()
    }

    expect(readdirSync(base)).toEqual(['Sia Storage (not uploaded)'])
  })

  it('keeps a listed library file the program that had it open wrote to', () => {
    const program = refuse('a.txt', 'rmSync', 'renameSync')
    expect(teardown(root(), sync)).toBe('pending')
    writeFileSync(at('a.txt'), 'saved by the program')

    program.on = false
    expect(teardown(root(), sync)).toBe('done')

    expect(readFileSync(join(base, 'Sia Storage (not uploaded)', 'a.txt'), 'utf8')).toBe(
      'saved by the program',
    )
  })

  it('finishes a teardown killed before it unregistered when the folder is next served, rather than serve it', () => {
    put(at('never sent.txt'), 'kept')
    const kill = spyOn(sync, 'prune').mockImplementationOnce(() => {
      throw new Error('killed')
    })
    expect(() => teardown(root(), sync)).toThrow('killed')
    kill.mockRestore()
    expect(registered).toBe(true)

    expect(teardown(root(), sync, false)).toBe('done')

    expect(registered).toBe(false)
    expect(readdirSync(base)).toEqual(['Sia Storage (not uploaded)'])
  })

  it.each([
    { name: 'a missing folder', make: () => rmSync(root(), { recursive: true }) },
    {
      name: 'an empty folder',
      make: () => {
        rmSync(root(), { recursive: true })
        mkdirSync(root())
      },
    },
  ])(
    'settles $name without the answer to whether it is registered, which a PC can block',
    ({ make }) => {
      make()
      const blocked: SyncRoot = {
        ...sync,
        registered: () => {
          throw new Error('PowerShell is blocked')
        },
      }

      expect(teardown(root(), blocked)).toBe('done')
    },
  )

  it('deletes the empty folder of an account with no files when it unregisters it', () => {
    rmSync(root(), { recursive: true })
    mkdirSync(root())

    expect(teardown(root(), sync)).toBe('done')

    expect(registered).toBe(false)
    expect(readdirSync(base)).toEqual([])
  })

  it("leaves an empty folder that is not registered and has no record, which may be the user's", () => {
    rmSync(root(), { recursive: true })
    mkdirSync(root())
    registered = false

    expect(teardown(root(), sync)).toBe('done')

    expect(readdirSync(root())).toEqual([])
  })

  it("leaves a folder of the user's own alone, which is not registered and has no record", () => {
    registered = false

    expect(teardown(root(), sync)).toBe('foreign')
    expect(teardown(root(), sync, false)).toBe('done')

    expect(existsSync(at('a.txt'))).toBe(true)
    expect(readdirSync(root())).not.toContain(TEARDOWN_RECORD)
  })

  it.each([
    { name: 'a file that is not JSON', make: (path: string) => writeFileSync(path, 'notes') },
    {
      name: 'a file of JSON without the record key',
      make: (path: string) => writeFileSync(path, '{"a.txt":""}'),
    },
    { name: 'a folder', make: (path: string) => mkdirSync(path) },
  ])("serves a folder holding $name of the user's by the record's name", ({ make }) => {
    make(at(TEARDOWN_RECORD))

    expect(teardown(root(), sync, false)).toBe('done')

    expect(registered).toBe(true)
    expect(existsSync(at('a.txt'))).toBe(true)
    expect(existsSync(at(TEARDOWN_RECORD))).toBe(true)
  })

  it("leaves a folder of the user's own holding a file by the record's name alone", () => {
    registered = false
    put(at(TEARDOWN_RECORD), 'notes')

    expect(teardown(root(), sync, false)).toBe('done')
    expect(teardown(root(), sync)).toBe('foreign')

    expect(existsSync(at('a.txt'))).toBe(true)
    expect(readFileSync(at(TEARDOWN_RECORD), 'utf8')).toBe('notes')
  })

  it.each([
    { name: 'a file', make: (path: string) => put(path, 'notes') },
    { name: 'a folder', make: (path: string) => put(join(path, 'notes.txt'), 'notes') },
  ])(
    "keeps $name of the user's by the record's name at sign-out, and takes the folder down",
    ({ make }) => {
      make(at(TEARDOWN_RECORD))

      expect(teardown(root(), sync)).toBe('done')

      expect(registered).toBe(false)
      expect(readdirSync(base)).toEqual(['Sia Storage (not uploaded)'])
      expect(readdirSync(join(base, 'Sia Storage (not uploaded)'))).toEqual([
        `${TEARDOWN_RECORD} (not uploaded)`,
      ])
    },
  )

  it('serves and signs out past a folder set aside earlier whose record Windows will not let it rewrite', () => {
    refuse('a.txt', 'rmSync')
    expect(teardown(root(), sync)).toBe('done')
    expect(readdirSync(base)).toEqual(['Sia Storage (not uploaded)'])
    registered = true
    library = ['c.txt']
    put(at('c.txt'))
    const real = fs.writeFileSync
    const refused = spyOn(fs, 'writeFileSync').mockImplementation(((path: string, data: string) => {
      if (path.includes('not uploaded'))
        throw Object.assign(new Error('Access is denied'), { code: 'EPERM' })
      return real(path, data)
    }) as typeof fs.writeFileSync)

    try {
      expect(teardown(root(), sync, false)).toBe('done')
      expect(teardown(root(), sync)).toBe('done')
    } finally {
      refused.mockRestore()
    }

    expect(registered).toBe(false)
    expect(readdirSync(base)).toEqual(['Sia Storage (not uploaded)'])
  })

  it('goes on with a teardown whose record a kill cut short as it was written', () => {
    put(at('never sent.txt'), 'kept')
    const program = refuse('a.txt', 'rmSync', 'renameSync')
    expect(teardown(root(), sync)).toBe('pending')
    const real = fs.writeFileSync
    const kill = spyOn(fs, 'writeFileSync').mockImplementationOnce(((
      path: string,
      data: string,
    ) => {
      real(path, data.slice(0, 5))
      throw new Error('killed')
    }) as typeof fs.writeFileSync)
    expect(() => teardown(root(), sync, false)).toThrow('killed')
    kill.mockRestore()

    program.on = false
    expect(teardown(root(), sync, false)).toBe('done')

    expect(readdirSync(base)).toEqual(['Sia Storage (not uploaded)'])
    expect(readdirSync(join(base, 'Sia Storage (not uploaded)'))).toEqual(['never sent.txt'])
  })

  /**
   * Has Windows refuse to delete the folder itself the first `times` times,
   * as it can for a few seconds after the sync root is unregistered, and
   * skips the waits between tries. Answers how many tries there were.
   */
  const refuseRoot = (times: number, run: () => void): number => {
    const real = fs.rmdirSync
    let tries = 0
    const rmdir = spyOn(fs, 'rmdirSync').mockImplementation(((path: string) => {
      if (path === root() && ++tries <= times) {
        throw Object.assign(new Error('in use'), { code: 'EBUSY' })
      }
      return real(path)
    }) as typeof fs.rmdirSync)
    const sleep = spyOn(Bun, 'sleepSync').mockImplementation(() => {})
    try {
      run()
    } finally {
      rmdir.mockRestore()
      sleep.mockRestore()
    }
    return tries
  }

  it('leaves an empty folder a terminal is in at its name, with no record', () => {
    const tries = refuseRoot(Infinity, () => expect(teardown(root(), sync)).toBe('done'))

    expect(tries).toBe(8)
    expect(readdirSync(root())).toEqual([])
  })

  it('deletes the emptied folder once Windows stops refusing it just after the unregister', () => {
    refuseRoot(3, () => expect(teardown(root(), sync)).toBe('done'))

    expect(readdirSync(base)).toEqual([])
  })

  it('deletes the empty folder of an account with no files once Windows stops refusing it', () => {
    rmSync(root(), { recursive: true })
    mkdirSync(root())

    refuseRoot(3, () => expect(teardown(root(), sync)).toBe('done'))

    expect(registered).toBe(false)
    expect(readdirSync(base)).toEqual([])
  })
})
