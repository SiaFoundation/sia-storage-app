import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderBatch, ProviderItem } from '@siastorage/core/types'
import { sendMissedChanges } from './missedChanges'
import type { ChangeTimes } from './journal'
import { openAgreedState, type SavedPut, type Row, type AgreedState } from './agreedState'
import { compare, type FolderNode, type JournalTimes, tookPut } from './stateDiff'

/*
 * One case per rule of `compare` and per step before it. The folder starts
 * as `docs` (ref 10) holding `a.txt` (ref 11) and `b.txt` (ref 12), and
 * `c.txt` (ref 13) at the top, each with a row. A case changes the folder,
 * the journal or the rows, and states the batch and the bytes sent.
 */
const ROOT = '1'
const row = (
  id: string,
  ref: string,
  name: string,
  parentId: string | null,
  over: Partial<Row> = {},
): Row => ({
  id,
  parentId,
  name,
  directory: id.startsWith('dir:'),
  version: id.startsWith('dir:') ? '' : `v-${id}`,
  ref,
  born: `born-${ref}`,
  state: 'placed',
  ...over,
})
const item = (
  ref: string,
  parent: string,
  name: string,
  over: Partial<FolderNode> = {},
): FolderNode => ({
  ref,
  parent,
  name,
  path: '',
  directory: !name.includes('.'),
  born: `born-${ref}`,
  id: '',
  changed: false,
  size: 1,
  ...over,
})
const startRows = () => [
  row('dir:d', '10', 'docs', null),
  row('a', '11', 'a.txt', 'dir:d'),
  row('b', '12', 'b.txt', 'dir:d'),
  row('c', '13', 'c.txt', null),
]
const startItems = () => [
  item('10', ROOT, 'docs', { id: 'dir:d' }),
  item('11', '10', 'a.txt', { id: 'a' }),
  item('12', '10', 'b.txt', { id: 'b' }),
  item('13', ROOT, 'c.txt', { id: 'c' }),
]

/** When the start began, which a change the journal gives no time takes. */
const STARTED = 1_000_000

type Case = {
  name: string
  rows?: (rows: Row[]) => Row[]
  items?: (items: FolderNode[]) => FolderNode[]
  journal?: Record<string, ChangeTimes> | 'gap'
  root?: string
  /** The root's reference number as the folder reads it now. */
  folderRoot?: string
  /** Paths that could not be read. */
  unreadable?: string[]
  /** Paths that could not be read when the journal position was saved. */
  skipped?: string[]
  /** The batch and puts, in words. */
  sends: string[] | 'reset' | 'rebuild'
}

/** Gives each item the path its parents and name make. */
function withPaths(items: FolderNode[]): FolderNode[] {
  const byRef = new Map(items.map((i) => [i.ref, i]))
  const pathOf = (i: FolderNode): string => {
    const up = byRef.get(i.parent)
    return up ? `${pathOf(up)}/${i.name}` : i.name
  }
  return items.map((i) => ({ ...i, path: pathOf(i) }))
}

function words(c: Case): string[] | 'reset' | 'rebuild' {
  const items = withPaths((c.items ?? ((i) => i))(startItems()))
  const journal: JournalTimes =
    c.journal === 'gap' ? 'gap' : new Map(Object.entries(c.journal ?? {}))
  const plan = compare(
    (c.rows ?? ((r) => r))(startRows()),
    {
      root: c.folderRoot ?? ROOT,
      items: new Map(items.map((i) => [i.ref, i])),
      unreadable: c.unreadable,
      skipped: c.skipped,
    },
    journal,
    c.root ?? ROOT,
    STARTED,
  )
  if (typeof plan === 'string') return plan
  const at = (t: number) => (t === STARTED ? 'at start' : `at ${t}`)
  return [
    ...plan.batch.folders.map(
      (f) => `folder ${f.from} ${f.to === null ? 'deleted' : `to ${f.to}`} ${at(f.at)}`,
    ),
    ...plan.batch.files.map(
      (f) => `file ${f.id} ${f.to === null ? 'deleted' : `to ${f.to}`} ${at(f.at)}`,
    ),
    ...plan.puts.map((p) => `put ${p.path} ${at(p.at)}${p.base ? ` over ${p.base}` : ''}`),
  ]
}

const without =
  (...refs: string[]) =>
  (items: FolderNode[]) =>
    items.filter((i) => !refs.includes(i.ref))
const change = (ref: string, over: Partial<FolderNode>) => (items: FolderNode[]) =>
  items.map((i) => (i.ref === ref ? { ...i, ...over } : i))

describe('compare, before comparing', () => {
  it.each<Case>([
    { name: 'runs no comparison where there are no rows', rows: () => [], sends: 'rebuild' },
    { name: 'drops the rows for a root made again', root: '99', sends: 'reset' },
    {
      name: 'takes a root whose reference number cannot be read as a folder that cannot be read',
      folderRoot: '',
      items: without('13'),
      journal: 'gap',
      sends: [],
    },
    {
      name: 'never compares a pending row, and sends its file as new',
      rows: (r) => [...r, row('p', '14', 'p.txt', null, { state: 'pending', ref: '' })],
      items: (i) => [...i, item('14', ROOT, 'p.txt', { changed: true })],
      journal: { '14': { written: 50 } },
      sends: ['put p.txt at 50'],
    },
    {
      name: 'reads a deleted row only for a put back, and compares none of it',
      rows: (r) => [...r, row('x', '15', 'x.txt', null, { state: 'deleted' })],
      journal: { '15': { gone: 40 } },
      sends: [],
    },
    {
      name: 'gives a row with no reference number that of the placeholder at its path holding its id',
      rows: (r) => r.map((x) => (x.id === 'c' ? { ...x, ref: '' } : x)),
      items: change('13', { name: 'c2.txt', ref: '13' }),
      journal: { '13': { renamed: 30 } },
      sends: [],
    },
    {
      name: 'leaves a row with no reference number and no placeholder to the library',
      rows: (r) => r.map((x) => (x.id === 'c' ? { ...x, ref: '' } : x)),
      items: without('13'),
      journal: { '13': { gone: 30 } },
      sends: [],
    },
    {
      name: 'compares only what the journal lists, with what is under a folder that moved',
      items: (i) => change('10', { name: 'papers' })(change('13', { name: 'unlisted.txt' })(i)),
      journal: { '10': { renamed: 20 } },
      sends: [
        'folder docs to papers at 20',
        'file a to papers/a.txt at 20',
        'file b to papers/b.txt at 20',
      ],
    },
    {
      name: 'compares everything in a folder with no row, which came in whole',
      items: (i) => [...i, item('20', ROOT, 'came'), item('21', '20', 'in.txt', { changed: true })],
      journal: { '20': { renamed: 60 } },
      sends: ['put came/in.txt at start'],
    },
    {
      name: 'compares everything where the journal has a gap, at the time the start began',
      items: change('13', { name: 'd.txt' }),
      journal: 'gap',
      sends: ['file c to d.txt at start'],
    },
    {
      name: 'leaves out a folder that cannot be read with everything in it, and deletes none of it',
      items: without('11', '12'),
      unreadable: ['docs'],
      journal: 'gap',
      sends: [],
    },
    {
      name: 'leaves out a folder that moved and then cannot be read, by its reference number, and deletes none of it',
      items: (i) => change('10', { name: 'papers' })(without('11', '12')(i)),
      unreadable: ['papers'],
      journal: { '10': { renamed: 20 }, '11': { gone: 21 } },
      sends: [],
    },
    {
      name: 'gives a folder row with no reference number that of its placeholder, so a file in it is not taken as moved or gone',
      rows: (r) => r.map((x) => (x.id === 'dir:d' ? { ...x, ref: '' } : x)),
      items: (i) => [...without('11')(i), item('30', '10', 'a.txt', { changed: true })],
      journal: { '11': { gone: 80 }, '30': { written: 79 } },
      sends: ['put docs/a.txt at 79 over v-a'],
    },
    {
      name: 'sends no delete for a file moved into a folder that cannot be read',
      items: without('11', '12', '13'),
      unreadable: ['docs'],
      journal: { '13': { renamed: 40, parent: '10' } },
      sends: [],
    },
    {
      name: 'deletes a file the journal says is gone while a folder cannot be read',
      items: without('11', '12', '13'),
      unreadable: ['docs'],
      journal: { '13': { gone: 41 } },
      sends: ['file c deleted at 41'],
    },
    {
      name: 'moves a file found in a folder that could not be read when the journal position was saved',
      items: change('13', { parent: '10' }),
      skipped: ['docs'],
      journal: {},
      sends: ['file c to docs/c.txt at start'],
    },
    {
      name: 'leaves out a file that cannot be read, and does not delete it',
      items: without('13'),
      unreadable: ['c.txt'],
      journal: { '13': { written: 30 } },
      sends: [],
    },
  ])('$name', (c) => expect(words(c)).toEqual(c.sends))

  it('sends a batch sent and not answered again first, and compares the rows it writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-diff-'))
    const agreed = openAgreedState(join(dir, 'agreed.db'))
    try {
      agreed.adopt('library')
      for (const r of startRows()) agreed.write(r)
      const again: ProviderBatch = {
        files: [{ id: 'c', to: 'c2.txt', at: 30 }],
        folders: [],
      }
      agreed.setSent({ batch: again, rows: [{ id: 'c', to: 'c2.txt' }] })
      // Renamed again after the stop.
      const items = withPaths(change('13', { name: 'c3.txt' })(startItems()))
      const listed = [
        { id: 'dir:d', name: 'docs', parentId: null },
        { id: 'a', name: 'a.txt', parentId: 'dir:d' },
        { id: 'b', name: 'b.txt', parentId: 'dir:d' },
        { id: 'c', name: 'c2.txt', parentId: null },
      ] as ProviderItem[]
      const sent: ProviderBatch[] = []

      await sendMissedChanges({
        agreed,
        started: 50,
        folder: () => ({ root: ROOT, items: new Map(items.map((i) => [i.ref, i])) }),
        journal: async () => new Map([['13', { renamed: 40 }]]),
        list: async () =>
          listed.map((i) => (i.id === 'c' && sent.length > 1 ? { ...i, name: 'c3.txt' } : i)),
        applyBatch: async (batch) => {
          sent.push(batch)
          return { files: batch.files.map(() => 'applied') }
        },
        put: async () => {
          throw new Error('nothing to put')
        },
        retag: () => true,
      })

      expect(sent).toEqual([again, { files: [{ id: 'c', to: 'c3.txt', at: 40 }], folders: [] }])
      expect(agreed.sent()).toBeNull()
      expect(agreed.get('c')).toMatchObject({ name: 'c3.txt', parentId: null, state: 'placed' })
    } finally {
      agreed.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps a batch sent again whose retag Windows refused for the next start, where the same pass sends another change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-diff-'))
    const agreed = openAgreedState(join(dir, 'agreed.db'))
    try {
      agreed.adopt('library')
      for (const r of startRows()) agreed.write(r)
      const again: ProviderBatch = { files: [{ id: 'c', to: 'c2.txt', at: 30 }], folders: [] }
      agreed.setSent({ batch: again, rows: [{ id: 'c', to: 'c2.txt' }] })
      // c was renamed before the stop, and a after it.
      const items = withPaths(
        change('11', { name: 'a2.txt' })(change('13', { name: 'c2.txt' })(startItems())),
      )
      // The library keeps c under another id at its new path, so its
      // placeholder must take that id, and a program holds c open.
      const listed = [
        { id: 'dir:d', name: 'docs', parentId: null },
        { id: 'a', name: 'a.txt', parentId: 'dir:d' },
        { id: 'b', name: 'b.txt', parentId: 'dir:d' },
        { id: 'c-kept', name: 'c2.txt', parentId: null, contentVersion: 'v-c' },
      ] as ProviderItem[]
      const sent: ProviderBatch[] = []

      await sendMissedChanges({
        agreed,
        started: 50,
        folder: () => ({ root: ROOT, items: new Map(items.map((i) => [i.ref, i])) }),
        journal: async () => new Map([['11', { renamed: 40 }]]),
        list: async () =>
          listed.map((i) => (i.id === 'a' && sent.length > 1 ? { ...i, name: 'a2.txt' } : i)),
        applyBatch: async (batch) => {
          sent.push(batch)
          return { files: batch.files.map(() => 'applied') }
        },
        put: async () => {
          throw new Error('nothing to put')
        },
        retag: () => false,
      })

      expect(sent).toEqual([
        again,
        { files: [{ id: 'a', to: 'docs/a2.txt', at: 40 }], folders: [] },
      ])
      expect(agreed.sent()?.batch.files).toContainEqual({ id: 'c', to: 'c2.txt', at: 30 })
      expect(agreed.sent()?.rows).toContainEqual({ id: 'c', to: 'c2.txt' })
      expect(agreed.get('a')).toMatchObject({ name: 'a2.txt', state: 'placed' })
    } finally {
      agreed.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('sends no older move of a file whose retag Windows refused at the start before, where the file was moved again while closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-diff-'))
    const agreed = openAgreedState(join(dir, 'agreed.db'))
    try {
      agreed.adopt('library')
      for (const r of startRows()) agreed.write(r)
      const again: ProviderBatch = { files: [{ id: 'c', to: 'c2.txt', at: 30 }], folders: [] }
      agreed.setSent({ batch: again, rows: [{ id: 'c', to: 'c2.txt' }] })
      const items = withPaths(change('13', { name: 'c3.txt' })(startItems()))
      const sent: ProviderBatch[] = []
      let retags = 0

      await sendMissedChanges({
        agreed,
        started: 50,
        folder: () => ({ root: ROOT, items: new Map(items.map((i) => [i.ref, i])) }),
        journal: async () => new Map([['13', { renamed: 40 }]]),
        // The library keeps c under another id where the batch moves it.
        list: async () =>
          [
            { id: 'dir:d', name: 'docs', parentId: null },
            { id: 'a', name: 'a.txt', parentId: 'dir:d' },
            { id: 'b', name: 'b.txt', parentId: 'dir:d' },
            { id: 'c-kept', name: sent.length > 1 ? 'c3.txt' : 'c2.txt', parentId: null },
          ].map((i) => ({ ...i, contentVersion: 'v-c' })) as ProviderItem[],
        applyBatch: async (batch) => {
          sent.push(batch)
          return { files: batch.files.map(() => 'applied') }
        },
        put: async () => {
          throw new Error('nothing to put')
        },
        // A program holds c open at the resend and has closed it by the move after.
        retag: () => retags++ > 0,
      })

      expect(sent).toEqual([again, { files: [{ id: 'c', to: 'c3.txt', at: 40 }], folders: [] }])
      expect(agreed.sent()).toBeNull()
      expect(agreed.get('c-kept')).toMatchObject({ name: 'c3.txt', state: 'placed' })
    } finally {
      agreed.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('sendMissedChanges', () => {
  type Deps = Parameters<typeof sendMissedChanges>[0]
  /** Runs the pass over the start's rows and `items` with `deps`, and answers the rows it leaves. */
  async function pass(deps: (agreed: AgreedState) => Partial<Deps>, items: FolderNode[]) {
    const dir = mkdtempSync(join(tmpdir(), 'state-diff-'))
    const agreed = openAgreedState(join(dir, 'agreed.db'))
    try {
      agreed.adopt('library')
      for (const r of startRows()) agreed.write(r)
      await sendMissedChanges({
        agreed,
        started: STARTED,
        folder: () => ({ root: ROOT, items: new Map(withPaths(items).map((i) => [i.ref, i])) }),
        journal: async () => 'gap',
        list: async () => [],
        applyBatch: async (batch) => ({ files: batch.files.map(() => 'applied') }),
        put: async () => {
          throw new Error('nothing to put')
        },
        retag: () => true,
        ...deps(agreed),
      })
      return agreed.all()
    } finally {
      agreed.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('saves a put and writes its row by the file the put reads the bytes from, which a save by replacement since the folder was read can have replaced', async () => {
    let saved: SavedPut | null = null
    const rows = await pass(
      (agreed) => ({
        put: async (_put, sending) => {
          sending({ ref: '99', born: 'born-99', size: 7, version: 'v-c2' })
          saved = agreed.savedPut()
          return { id: 'c', parentId: null, name: 'c.txt', contentVersion: 'v-c2' } as ProviderItem
        },
      }),
      change('13', { changed: true })(startItems()),
    )
    expect(saved).toMatchObject({ ref: '99', born: 'born-99', size: 7, path: 'c.txt' })
    expect(rows.find((r) => r.id === 'c')).toMatchObject({
      ref: '99',
      born: 'born-99',
      version: 'v-c2',
    })
  })

  it('gives the rows in a folder the batch moved the id of the folder the library makes again at its path, where another device had taken the old one', async () => {
    const listed = [
      { id: 'dir:new', name: 'papers', parentId: null, kind: 'dir' },
      { id: 'a', name: 'a.txt', parentId: 'dir:new', kind: 'file' },
      { id: 'b', name: 'b.txt', parentId: 'dir:new', kind: 'file' },
      { id: 'c', name: 'c.txt', parentId: null, kind: 'file' },
    ] as ProviderItem[]
    const rows = await pass(
      () => ({ list: async () => listed }),
      change('10', { name: 'papers' })(startItems()),
    )
    const byId = new Map(rows.map((r) => [r.id, r]))
    expect(byId.has('dir:d')).toBe(false)
    expect(byId.get('dir:new')).toMatchObject({ name: 'papers', ref: '10', state: 'placed' })
    expect([byId.get('a')?.parentId, byId.get('b')?.parentId]).toEqual(['dir:new', 'dir:new'])
  })

  it("gives the row of a file the batch moved the id the library keeps it under at its new path, where another device's later version kept the old id at the old path", async () => {
    const listed = [
      { id: 'dir:d', name: 'docs', parentId: null, kind: 'dir' },
      { id: 'c', name: 'c.txt', parentId: null, kind: 'file', contentVersion: 'v-peer' },
      { id: 'c2', name: 'e.txt', parentId: null, kind: 'file', contentVersion: 'v-c' },
    ] as ProviderItem[]
    const rows = await pass(
      () => ({ list: async () => listed }),
      change('13', { name: 'e.txt' })(startItems()),
    )
    const byId = new Map(rows.map((r) => [r.id, r]))
    expect(byId.has('c')).toBe(false)
    expect(byId.get('c2')).toMatchObject({ name: 'e.txt', ref: '13', state: 'placed' })
  })
})

describe('compare, one rule each', () => {
  it.each<Case>([
    {
      name: '1: leaves a file at the same path with the same bytes',
      journal: { '11': { renamed: 5 } },
      sends: [],
    },
    {
      name: '2: places a file renamed at its own rename time',
      items: change('11', { name: 'a2.txt' }),
      journal: { '11': { renamed: 30 } },
      sends: ['file a to docs/a2.txt at 30'],
    },
    {
      name: "2: places a file whose folder moved at that folder's time",
      items: change('10', { parent: ROOT, name: 'papers' }),
      journal: { '10': { renamed: 40 } },
      sends: [
        'folder docs to papers at 40',
        'file a to papers/a.txt at 40',
        'file b to papers/b.txt at 40',
      ],
    },
    {
      name: "2: places a file moved into a new folder at its old folder's path, which that folder's delete would reach",
      items: (i) => [
        ...without('10', '12')(change('11', { parent: '40' })(i)),
        item('40', ROOT, 'docs'),
      ],
      journal: {
        '10': { gone: 100 },
        '12': { gone: 100 },
        '40': { written: 110 },
        '11': { renamed: 120 },
      },
      sends: ['folder docs deleted at 100', 'file a to docs/a.txt at 120', 'file b deleted at 100'],
    },
    {
      name: "2: places each file of a folder moved into a new folder at its old folder's path, at that move's time",
      rows: (r) => [
        row('dir:t', '20', 'top', null),
        ...r.map((x) => (x.id === 'dir:d' ? { ...x, parentId: 'dir:t' } : x)),
      ],
      items: (i) => [item('21', ROOT, 'top'), ...change('10', { parent: '21' })(i)],
      journal: { '20': { gone: 100 }, '21': { written: 110 }, '10': { renamed: 120 } },
      sends: [
        'folder top/docs to top/docs at 120',
        'folder top deleted at 100',
        'file a to top/docs/a.txt at 120',
        'file b to top/docs/b.txt at 120',
      ],
    },
    {
      name: '3: puts the bytes of a file saved in place at its write time',
      items: change('13', { changed: true }),
      journal: { '13': { written: 70 } },
      sends: ['put c.txt at 70 over v-c'],
    },
    {
      name: '4: saves a file replaced at its path, not a delete',
      items: (i) => [...without('13')(i), item('30', ROOT, 'C.TXT', { changed: true })],
      journal: { '13': { gone: 80 }, '30': { written: 79, renamed: 81 } },
      sends: ['file c to C.TXT at 81', 'put C.TXT at 79 over v-c'],
    },
    {
      name: "1: leaves a plain file with its row's reference number and bytes, as one put back from the Recycle Bin unedited",
      items: change('13', { id: '' }),
      journal: { '13': { renamed: 5 } },
      sends: [],
    },
    {
      name: "4: saves a file replaced at its path where the row's file is a backup marked as no item's, and leaves the backup",
      items: (i) => [
        ...change('13', { name: 'c.bak', id: '', unnamed: true })(i),
        item('30', ROOT, 'c.txt', { changed: true }),
      ],
      journal: { '13': { renamed: 80 }, '30': { written: 81 } },
      sends: ['put c.txt at 81 over v-c'],
    },
    {
      name: "4: places a file replaced at its path in a folder that moved, at the folder's time",
      items: (i) => [
        ...change('10', { name: 'papers' })(without('11')(i)),
        item('30', '10', 'a.txt', { changed: true }),
      ],
      journal: { '10': { renamed: 20 }, '11': { gone: 15 }, '30': { written: 14 } },
      sends: [
        'folder docs to papers at 20',
        'file b to papers/b.txt at 20',
        'file a to papers/a.txt at 20',
        'put papers/a.txt at 14 over v-a',
      ],
    },
    {
      name: "5: places and saves the one file with no row that has the gone row's creation time",
      items: (i) => [
        ...without('13')(i),
        item('30', '10', 'moved.txt', { changed: true, born: 'born-13' }),
      ],
      journal: { '13': { gone: 80 }, '30': { written: 79, renamed: 90 } },
      sends: ['file c to docs/moved.txt at 90', 'put docs/moved.txt at 79 over v-c'],
    },
    {
      name: "5: places the file at the gone row's own path where it is in a new folder at its old folder's path, which that folder's delete would reach",
      items: (i) => [
        ...without('10', '11', '12')(i),
        item('40', ROOT, 'docs'),
        item('30', '40', 'a.txt', { changed: true, born: 'born-11' }),
      ],
      journal: {
        '10': { gone: 100 },
        '11': { gone: 99 },
        '12': { gone: 100 },
        '40': { written: 110 },
        '30': { written: 98, renamed: 120 },
      },
      sends: [
        'folder docs deleted at 100',
        'file a to docs/a.txt at 120',
        'file b deleted at 100',
        'put docs/a.txt at 98 over v-a',
      ],
    },
    {
      name: '5: does not fire where two files have that creation time',
      items: (i) => [
        ...without('13')(i),
        item('30', ROOT, 'x.txt', { changed: true, born: 'born-13' }),
        item('31', ROOT, 'y.txt', { changed: true, born: 'born-13' }),
      ],
      journal: { '13': { gone: 80 }, '30': { written: 81 }, '31': { written: 82 } },
      sends: ['file c deleted at 80', 'put x.txt at 81', 'put y.txt at 82'],
    },
    {
      name: '5: does not fire where another gone row has that creation time, one rule 4 took included',
      rows: (r) => r.map((x) => (x.id === 'a' || x.id === 'c' ? { ...x, born: 'born-x' } : x)),
      items: (i) => [
        ...without('11', '13')(i),
        item('30', '10', 'a.txt', { changed: true, born: 'born-x' }),
        item('31', ROOT, 'moved.txt', { changed: true, born: 'born-x' }),
      ],
      journal: {
        '11': { gone: 70 },
        '13': { gone: 80 },
        '30': { written: 71 },
        '31': { written: 81 },
      },
      sends: ['file c deleted at 80', 'put docs/a.txt at 71 over v-a', 'put moved.txt at 81'],
    },
    {
      name: "6: deletes the files of a gone folder at that folder's time, with the folder",
      items: without('10', '11', '12'),
      journal: { '10': { gone: 100 }, '11': { gone: 99 }, '12': { gone: 99 } },
      sends: ['folder docs deleted at 100', 'file a deleted at 100', 'file b deleted at 100'],
    },
    {
      name: '7: deletes a file on its own at the time it left',
      items: without('13'),
      journal: { '13': { gone: 110 } },
      sends: ['file c deleted at 110'],
    },
    {
      name: '7: takes the time of the gone folder its last record put it in, with no record of its own',
      items: without('13'),
      journal: { '13': { renamed: 5, parent: '40' }, '40': { gone: 120 } },
      sends: ['file c deleted at 120'],
    },
    {
      name: '7: deletes a file moved into a subfolder of a folder that left the root at the time that folder left',
      rows: (r) => [...r, row('dir:s', '20', 'sub', 'dir:d')],
      items: without('10', '11', '12', '13'),
      journal: { '10': { gone: 120 }, '13': { renamed: 125, parent: '20' } },
      sends: [
        'folder docs deleted at 120',
        'file a deleted at 120',
        'file b deleted at 120',
        'file c deleted at 120',
      ],
    },
    {
      name: '8: puts a file back from the Recycle Bin by its deleted row',
      rows: (r) => [...r, row('x', '15', 'x.txt', null, { state: 'deleted' })],
      items: (i) => [...i, item('15', ROOT, 'x.txt')],
      journal: { '15': { renamed: 130 } },
      sends: ['file x to x.txt at 130'],
    },
    {
      name: '8: puts a file back with its folder at the time the folder was put back, and a new file in it too',
      rows: (r) => [
        ...r,
        row('dir:g', '16', 'gone', null, { state: 'deleted' }),
        row('y', '17', 'y.txt', 'dir:g', { state: 'deleted' }),
      ],
      items: (i) => [
        ...i,
        item('16', ROOT, 'gone'),
        item('17', '16', 'y.txt'),
        item('18', '16', 'z.txt', { changed: true }),
      ],
      journal: { '16': { renamed: 300 }, '17': { renamed: 20 }, '18': { renamed: 25 } },
      sends: ['file y to gone/y.txt at 300', 'put gone/z.txt at 300'],
    },
    {
      name: '9: sends nothing of its own for a new folder',
      items: (i) => [...i, item('50', ROOT, 'new')],
      journal: { '50': { written: 140 } },
      sends: [],
    },
    {
      name: "2: places a file under a folder whose row is pending at that folder's last move, where it is later than the file's own",
      rows: (r) => r.map((x) => (x.id === 'dir:d' ? { ...x, state: 'pending' as const } : x)),
      items: change('10', { name: 'papers' }),
      journal: { '10': { renamed: 90 }, '11': { renamed: 20 } },
      sends: ['file a to papers/a.txt at 90', 'file b to papers/b.txt at 90'],
    },
    {
      name: '10: puts a new file at its write time',
      items: (i) => [...i, item('51', '10', 'n.txt', { changed: true })],
      journal: { '51': { written: 150 } },
      sends: ['put docs/n.txt at 150'],
    },
  ])('$name', (c) => expect(words(c)).toEqual(c.sends))
})

describe('tookPut', () => {
  const put = { ref: '9', born: 'born-9', path: 'docs/n.txt', at: 500, size: 3, version: 'v-n' }
  const there = (over: Partial<ProviderItem> = {}) =>
    ({ id: 'n', size: 3, contentVersion: 'v-n', modifiedAt: 500, ...over }) as ProviderItem

  it("takes bytes sent before a stop as the library's where its file at the path has their content version and a time not before theirs", () => {
    expect(tookPut(put, there())).toBe(true)
    expect(tookPut(put, there({ modifiedAt: 501 }))).toBe(true)
  })

  it('takes them as not sent where the library has no file there, or one of another size or an earlier time', () => {
    expect(tookPut(put, undefined)).toBe(false)
    expect(tookPut(put, there({ size: 4 }))).toBe(false)
    expect(tookPut(put, there({ modifiedAt: 400 }))).toBe(false)
  })

  it("takes them as not sent where the library has another device's later version of the same size there", () => {
    expect(tookPut(put, there({ contentVersion: 'v-peer', modifiedAt: 600 }))).toBe(false)
  })
})
