import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderItem } from '@siastorage/core/types'
import { Callback, type CloudEvent, type CloudFiles } from './cloudFiles'
import { createFolder, prune } from './folder'

/*
 * The folder's logic against a real directory, with Windows stood in for.
 * `fakeCloud` keeps what Cloud Files keeps for a file, by file number, so a
 * rename keeps a placeholder and a file written in its place is a plain one,
 * as on Windows. A placeholder has its full size and its own time from the
 * start, and fetching its bytes changes neither, also as on Windows.
 * `daemon` answers `app.provider` and records each call.
 */

type Held = {
  identity: string
  inSync: boolean
  hydrated: boolean
  pinned: boolean
  unpinned: boolean
}

function fakeCloud() {
  const held = new Map<bigint, Held>()
  const of = (path: string) =>
    existsSync(path) ? held.get(statSync(path, { bigint: true }).ino) : undefined
  /** Files a program has open, which cannot be dehydrated. */
  const open = new Set<string>()
  const hydrations: string[] = []
  const failed: CloudEvent[] = []
  /** Writes a placeholder's bytes without the write counting as a change to the file. */
  const fill = (path: string, bytes: Uint8Array, modifiedAt = statSync(path).mtimeMs) => {
    writeFileSync(path, bytes)
    utimesSync(path, modifiedAt / 1000, modifiedAt / 1000)
  }
  const cloud: CloudFiles = {
    poll: () => null,
    create(path, placeholder) {
      if (existsSync(path)) return false
      if (placeholder.directory) mkdirSync(path)
      else fill(path, new Uint8Array(placeholder.size), placeholder.modifiedAt)
      held.set(statSync(path, { bigint: true }).ino, {
        identity: placeholder.identity,
        inSync: placeholder.inSync,
        hydrated: placeholder.directory,
        pinned: false,
        unpinned: false,
      })
      return true
    },
    update(path, placeholder, dehydrate = false, verify = false) {
      const file = of(path)
      if (!file || (dehydrate && open.has(path)) || (verify && !file.inSync)) return false
      if (dehydrate && file.pinned) throw new Error('The file is pinned')
      if (dehydrate && !file.inSync) throw new Error('The file is not in sync')
      Object.assign(file, { identity: placeholder.identity, inSync: placeholder.inSync })
      if (dehydrate) {
        file.hydrated = false
        fill(path, new Uint8Array(placeholder.size), placeholder.modifiedAt)
      }
      return true
    },
    dehydrate(path) {
      const file = of(path)
      if (!file || open.has(path)) return 'busy'
      if (file.pinned || !file.inSync) return 'refused'
      file.hydrated = false
      return 'done'
    },
    hydrate: (path) => void hydrations.push(path),
    transfer(fetch, data, offset) {
      const [path, file] = [...paths()].find(([, f]) => f.identity === fetch.identity) ?? []
      if (!path || !file) throw new Error('No such placeholder')
      const bytes = readFileSync(path)
      Buffer.from(data).copy(bytes, offset)
      fill(path, bytes)
      file.hydrated = offset + data.length >= Math.min(fetch.offset + fetch.length, bytes.length)
    },
    failTransfer: (fetch) => void failed.push(fetch),
    placeholder(path) {
      const file = of(path)
      return file ? { identity: file.identity, inSync: file.inSync } : null
    },
    attributes(path) {
      if (!existsSync(path)) return null
      const file = of(path)
      return {
        hydrated: file?.hydrated ?? true,
        pinned: file?.pinned ?? false,
        unpinned: file?.unpinned ?? false,
      }
    },
    pin(path, pinned) {
      const file = of(path)
      if (file) Object.assign(file, { pinned, unpinned: false })
      return file !== undefined
    },
    disconnect() {},
  }
  let root = ''
  function* paths(dir = root): Generator<[string, Held]> {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      const file = of(path)
      if (file) yield [path, file]
      if (statSync(path).isDirectory()) yield* paths(path)
    }
  }
  return { cloud, of, open, hydrations, failed, at: (dir: string) => void (root = dir) }
}

function item(id: string, name: string, over: Partial<ProviderItem> = {}): ProviderItem {
  return {
    id,
    parentId: null,
    name,
    kind: 'file',
    mimeType: '',
    size: 4,
    createdAt: 1_000,
    modifiedAt: 2_000,
    contentVersion: 'v1',
    metadataVersion: 'm1',
    uploaded: true,
    uploading: false,
    downloaded: false,
    downloading: false,
    progress: 0,
    ...over,
  }
}

const dir = (id: string, name: string, over: Partial<ProviderItem> = {}) =>
  item(id, name, { kind: 'dir', size: 0, contentVersion: id, ...over })

/** 450 files, more than the 200 steps the folder takes between the turns it gives the event loop. */
const many = (parentId: string | null = null) =>
  Array.from({ length: 450 }, (_, i) => item(`f${i}`, `f${i}.txt`, { parentId }))

describe('the File Explorer folder', () => {
  let base: string
  let root: string
  let handoffDir: string
  let windows: ReturnType<typeof fakeCloud>
  let folder: ReturnType<typeof createFolder>
  /** What the daemon lists, and every call made to it. */
  let library: ProviderItem[]
  /** The anchor `list` answers with, which names the library a rebuild reads. */
  let listedFrom = 'anchor-1'
  /** Runs as the daemon answers a `list`, as a daemon replaced mid-rebuild does. */
  let whileListing: (() => void) | undefined
  let calls: unknown[][]
  /** The bytes the daemon holds for a file, served to a read. */
  let stored: Map<string, Buffer>
  let fails: Set<string>
  /** Runs while the daemon is answering a range, before it answers. */
  let whileFetching: (() => Promise<void>) | undefined
  const abs = (rel: string) => join(root, rel)
  const called = (method: string) => calls.filter(([m]) => m === method).map(([, ...args]) => args)
  const event = (type: number, id: string, rel: string, over: Partial<CloudEvent> = {}) =>
    folder.handle({
      type,
      transferKey: 0n,
      requestKey: 0n,
      offset: 0,
      length: 0,
      identity: windows.of(abs(rel))?.identity ?? `${id}\nv1`,
      ...over,
    })

  async function daemon<T>(method: string, ...args: unknown[]): Promise<T> {
    calls.push([method, ...args])
    if (fails.has(method)) throw new Error(`${method} failed`)
    if (method === 'fetchRange') await whileFetching?.()
    const answer = (): unknown => {
      switch (method) {
        case 'list':
          whileListing?.()
          return { items: library, anchor: listedFrom }
        case 'fetchRange': {
          const [id, dest, offset, length] = args as [string, string, number, number]
          const bytes = (stored.get(id) ?? Buffer.alloc(0)).subarray(offset, offset + length)
          // A daemon on Windows writes a range at the front of the handoff file.
          writeFileSync(dest, bytes)
          const size = stored.get(id)?.length ?? 0
          return { offset, bytes: bytes.length, item: item(id, 'served', { size }) }
        }
        default:
          return undefined
      }
    }
    return answer() as T
  }

  /** Starts the folder over the library as listed, as the provider does when it connects. */
  async function start(items: ProviderItem[] = []): Promise<void> {
    library = items
    folder = createFolder({ root, handoffDir, cloud: windows.cloud, daemon })
    await folder.refresh()
    calls.length = 0
  }

  /** Reads a placeholder as a program does: Windows asks for the bytes, and the file is then whole. */
  async function read(id: string, rel: string, bytes: string): Promise<void> {
    stored.set(id, Buffer.from(bytes))
    await event(Callback.fetch, id, rel, { length: bytes.length })
  }

  /** Writes to a file in the folder as a program does. Windows marks a placeholder written to as not in sync. */
  function write(rel: string, text: string): void {
    writeFileSync(abs(rel), text)
    const file = windows.of(abs(rel))
    if (file) file.inSync = false
  }

  const changesOf = (items: ProviderItem[], deletedIds: string[] = []) => ({
    items,
    deletedIds,
    anchor: 'anchor-2',
    hasMore: false,
    expired: false,
  })

  /** Every entry under the folder by its path, as its placeholder's identity, or `plain` for a file Cloud Files does not know. */
  function shown(dir = root): Record<string, string> {
    const entries: Record<string, string> = {}
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      entries[path.slice(root.length + 1)] = windows.of(path)?.identity ?? 'plain'
      if (statSync(path).isDirectory()) Object.assign(entries, shown(path))
    }
    return entries
  }

  /** Runs `act` while each `fs` call named fails as Windows fails it on a file a program holds open. */
  async function whileInUse<T>(
    names: ('renameSync' | 'rmSync')[],
    act: () => Promise<T>,
    code = 'EBUSY',
  ): Promise<T> {
    const spies = names.map((name) =>
      spyOn(fs, name).mockImplementation(() => {
        throw Object.assign(new Error('The file is in use'), { code })
      }),
    )
    try {
      return await act()
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  }

  /** How many turns `act` gives the event loop, counted as asked for. A timer would miss a turn shorter than its tick. */
  async function turnsDuring(act: () => Promise<unknown>): Promise<number> {
    const given = spyOn(globalThis, 'setImmediate')
    try {
      await act()
      return given.mock.calls.length
    } finally {
      given.mockRestore()
    }
  }

  /** Puts a link at `rel` to a folder outside the library, in place of whatever is there, and returns that folder. */
  function linkOutside(rel: string): string {
    const outside = join(base, 'outside')
    mkdirSync(outside)
    rmSync(abs(rel), { recursive: true, force: true })
    symlinkSync(outside, abs(rel))
    return outside
  }

  /** Makes a placeholder with no bytes straight through Cloud Files, as a program's copy of one is made. */
  const placeholder = (path: string, identity: string, inSync = true) =>
    windows.cloud.create(path, {
      identity,
      size: 4,
      createdAt: 0,
      modifiedAt: 0,
      directory: false,
      inSync,
    })

  /** Makes Windows' next update of a placeholder run just after a program saves `text` to `a.txt`. */
  function saveDuringUpdate(text: string): void {
    const update = windows.cloud.update
    spyOn(windows.cloud, 'update').mockImplementationOnce((...args) => {
      write('a.txt', text)
      return update(...args)
    })
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'windows-folder-'))
    root = join(base, 'Sia Storage')
    handoffDir = join(base, 'handoff')
    listedFrom = 'anchor-1'
    whileListing = undefined
    mkdirSync(root)
    mkdirSync(handoffDir)
    windows = fakeCloud()
    windows.at(root)
    calls = []
    stored = new Map()
    fails = new Set()
    whileFetching = undefined
  })

  afterEach(() => rmSync(base, { recursive: true, force: true }))

  describe('showing the library', () => {
    it('makes each listed item a placeholder with no bytes, a folder before the file in it', async () => {
      await start([
        item('a', 'inner.txt', { parentId: 'dir:d' }),
        dir('dir:d', 'docs'),
        item('b', 'b.txt'),
      ])

      expect(readdirSync(root).sort()).toEqual(['b.txt', 'docs'])
      expect(windows.of(abs('docs/inner.txt'))).toMatchObject({
        identity: 'a\nv1',
        hydrated: false,
      })
      expect(windows.of(abs('b.txt'))?.inSync).toBe(true)
    })

    it('leaves a file not yet uploaded out of sync, and marks it in sync once it uploads', async () => {
      await start([item('a', 'a.txt', { uploaded: false })])
      expect(windows.of(abs('a.txt'))?.inSync).toBe(false)

      await folder.changes(changesOf([item('a', 'a.txt')]))

      expect(windows.of(abs('a.txt'))?.inSync).toBe(true)
    })

    it('moves a file the library renamed or moved, and a folder with what is in it', async () => {
      await start([
        dir('dir:d', 'docs'),
        item('a', 'a.txt', { parentId: 'dir:d' }),
        item('b', 'b.txt'),
      ])

      await folder.changes(
        changesOf([dir('dir:d', 'papers'), item('b', 'renamed.txt', { parentId: 'dir:d' })]),
      )

      expect(readdirSync(root)).toEqual(['papers'])
      expect(readdirSync(abs('papers')).sort()).toEqual(['a.txt', 'renamed.txt'])
      expect(windows.of(abs('papers/renamed.txt'))?.identity).toBe('b\nv1')
    })

    describe('a path a file holds until a program closes it or another item leaves it', () => {
      it.each<{
        name: string
        items: ProviderItem[]
        act: () => Promise<void>
        shows: Record<string, string>
      }>([
        {
          name: 'moves a file once a program that held it open closes it',
          items: [item('a', 'a.txt')],
          act: async () => {
            await whileInUse(['renameSync'], () => folder.changes(changesOf([item('a', 'b.txt')])))
            expect(shown()).toEqual({ 'a.txt': 'a\nv1' })
            await event(Callback.closed, 'a', 'a.txt')
          },
          shows: { 'b.txt': 'a\nv1' },
        },
        {
          name: 'shows a new file at the path of one a program held open, on the page after the program closes it',
          items: [item('a', 'a.txt')],
          act: async () => {
            await whileInUse(['renameSync'], () =>
              folder.changes(changesOf([item('a', 'old.txt'), item('b', 'a.txt')])),
            )
            expect(shown()).toEqual({ 'a.txt': 'a\nv1' })
            await event(Callback.closed, 'a', 'a.txt')
            await folder.changes(changesOf([]))
          },
          shows: { 'old.txt': 'a\nv1', 'a.txt': 'b\nv1' },
        },
        {
          name: 'shows a new file at the path of a deleted one a program held open, on the page after the program closes it',
          items: [item('a', 'a.txt')],
          act: async () => {
            await whileInUse(['rmSync'], () =>
              folder.changes(changesOf([item('b', 'a.txt')], ['a'])),
            )
            expect(shown()).toEqual({ 'a.txt': 'a\nv1' })
            await event(Callback.closed, 'a', 'a.txt')
            await folder.changes(changesOf([]))
          },
          shows: { 'a.txt': 'b\nv1' },
        },
        {
          name: 'shows the files of a folder whose path was taken during a rebuild, once the path is free',
          items: [item('a', 'report')],
          act: async () => {
            library = [
              item('a', 'old'),
              dir('dir:r', 'report'),
              item('c', 'c.txt', { parentId: 'dir:r' }),
            ]
            await whileInUse(['renameSync'], () => folder.refresh())
            await event(Callback.closed, 'a', 'report')
            await folder.changes(changesOf([]))
          },
          shows: { old: 'a\nv1', report: 'dir:r\ndir:r', 'report/c.txt': 'c\nv1' },
        },
        {
          name: 'finishes a rebuild in which a held file cannot take its new path yet',
          items: [item('x', 'x.txt')],
          act: async () => {
            library = [item('x', 'A.txt'), item('y', 'a.txt')]
            expect(await whileInUse(['renameSync'], () => folder.refresh())).toBe('anchor-1')
          },
          shows: { 'x.txt': 'x\nv1', 'a.txt': 'y\nv1' },
        },
        {
          name: 'shows a new item at the path of a file made here, once that file is gone',
          items: [],
          act: async () => {
            writeFileSync(abs('a.txt'), 'made here')
            await folder.changes(changesOf([item('a', 'a.txt')]))
            expect(shown()).toEqual({ 'a.txt': 'plain' })
            expect(readFileSync(abs('a.txt'), 'utf8')).toBe('made here')
            rmSync(abs('a.txt'))
            await folder.changes(changesOf([]))
          },
          shows: { 'a.txt': 'a\nv1' },
        },
        {
          name: 'moves a file that waited for a program to close it, once the path taken meanwhile is free',
          items: [item('x', 'x.txt')],
          act: async () => {
            await whileInUse(['renameSync'], () => folder.changes(changesOf([item('x', 'a.txt')])))
            await folder.changes(changesOf([item('y', 'a.txt')]))
            await event(Callback.closed, 'x', 'x.txt')
            await folder.changes(changesOf([item('y', 'b.txt')]))
          },
          shows: { 'a.txt': 'x\nv1', 'b.txt': 'y\nv1' },
        },
        {
          name: 'moves a file to a path another item leaves later in the same batch',
          items: [item('a', 'a.txt'), item('b', 'b.txt')],
          act: () => folder.changes(changesOf([item('a', 'b.txt'), item('b', 'c.txt')])),
          shows: { 'b.txt': 'a\nv1', 'c.txt': 'b\nv1' },
        },
        {
          name: 'makes a placeholder for a new item at a path another item leaves later in the same batch',
          items: [item('old', 'a.txt')],
          act: () => folder.changes(changesOf([item('new', 'a.txt'), item('old', 'b.txt')])),
          shows: { 'a.txt': 'new\nv1', 'b.txt': 'old\nv1' },
        },
      ])('$name', async ({ items, act, shows }) => {
        await start(items)

        await act()

        expect(shown()).toEqual(shows)
      })
    })

    it('rebuilds from the folder and the library when callbacks were lost, and with the next page of changes when that rebuild failed', async () => {
      await start([item('a', 'a.txt')])
      rmSync(abs('a.txt'))
      await folder.handle('dropped')
      expect(readdirSync(root)).toEqual(['a.txt'])

      fails.add('list')
      await expect(folder.handle('dropped')).rejects.toThrow()
      fails.delete('list')
      calls.length = 0

      await folder.changes(changesOf([]))

      expect(called('list')).toHaveLength(1)
    })

    it('rebuilds past a folder it cannot list', async () => {
      await start([dir('dir:d', 'docs'), item('a', 'a.txt')])
      const list = fs.readdirSync
      const readdir = spyOn(fs, 'readdirSync').mockImplementation(((path: string, ...rest: []) => {
        if (path === abs('docs'))
          throw Object.assign(new Error('Access is denied'), { code: 'EPERM' })
        return list(path, ...rest)
      }) as typeof fs.readdirSync)

      try {
        await folder.refresh()
      } finally {
        readdir.mockRestore()
      }

      expect(windows.of(abs('a.txt'))?.identity).toBe('a\nv1')
    })

    it.each<{ name: string; items: ProviderItem[]; act: () => Promise<unknown>; empties?: true }>([
      {
        name: 'gives a callback from Windows its turn while a large folder the library dropped is removed',
        items: [dir('dir:d', 'docs'), ...many('dir:d')],
        act: () => folder.changes(changesOf([], ['dir:d', ...many().map((file) => file.id)])),
        empties: true,
      },
      {
        name: 'gives a callback from Windows its turn while it first reads a large folder',
        items: many(),
        act: async () => {
          folder = createFolder({ root, handoffDir, cloud: windows.cloud, daemon })
          // A question that looks at no entry, so the wait is for the first read alone.
          expect(await folder.answer('dehydrate', [])).toEqual({})
        },
      },
      {
        name: 'gives a callback from Windows its turn while many dropped files are removed',
        items: many(),
        act: () =>
          folder.changes(
            changesOf(
              [],
              many().map((file) => file.id),
            ),
          ),
        empties: true,
      },
      {
        name: 'gives a callback from Windows its turn between many changed paths waiting for theirs',
        items: many(),
        act: () => Promise.all(many().map((file) => folder.examine(file.name))),
      },
      {
        name: 'gives a callback from Windows its turn while the daemon is told which of many files the folder holds',
        items: many(),
        act: () => folder.answer('list', []),
      },
      {
        name: 'gives a callback from Windows its turn during a rebuild of a large library',
        items: [],
        act: () => {
          library = many()
          return folder.refresh()
        },
      },
    ])('$name', async ({ items, act, empties }) => {
      await start(items)

      expect(await turnsDuring(act)).toBeGreaterThan(0)
      if (empties) expect(readdirSync(root)).toEqual([])
    })

    it('does not look through a dropped folder again for each file a page moves out of it', async () => {
      const files = Array.from({ length: 300 }, (_, i) => item(`f${i}`, `f${i}.txt`))
      await start([dir('dir:d', 'docs'), ...files.map((file) => ({ ...file, parentId: 'dir:d' }))])

      const turns = await turnsDuring(() => folder.changes(changesOf(files, ['dir:d'])))

      // A look at the folder for each file would be 45,000 steps, a turn every 200.
      expect(turns).toBeLessThan(20)
      expect(readdirSync(root)).toHaveLength(300)
    })

    it('does not look through a dropped folder again for each changed path in it', async () => {
      const files = Array.from({ length: 600 }, (_, i) => item(`f${i}`, `f${i}.txt`))
      await start([dir('dir:d', 'docs'), ...files.map((file) => ({ ...file, parentId: 'dir:d' }))])
      const moved = files.slice(0, 300)
      await folder.changes(changesOf(moved, ['dir:d']))

      // The watch reports the path each file left.
      const turns = await turnsDuring(() =>
        Promise.all(moved.map((file) => folder.examine(join('docs', file.name)))),
      )

      // A look through the 300 files still in the folder for each path
      // would be 90,000 steps, a turn every 200.
      expect(turns).toBeLessThan(20)
      expect(readdirSync(abs('docs'))).toHaveLength(300)
    })

    it('keeps a file a program saved by replacing it, whatever the library does with the item', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      rmSync(abs('a.txt'))
      writeFileSync(abs('a.txt'), 'saved by replacing the file')

      await folder.changes(changesOf([item('a', 'a.txt', { contentVersion: 'v2' })]))
      await folder.changes(changesOf([], ['a']))

      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('saved by replacing the file')
    })

    it('applies the rest of a page when a dropped folder cannot be removed', async () => {
      await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })])
      const rmdir = spyOn(fs, 'rmdirSync').mockImplementation(() => {
        throw Object.assign(new Error('Access is denied'), { code: 'EACCES' })
      })

      try {
        await folder.changes(changesOf([item('a', 'a.txt'), item('b', 'b.txt')], ['dir:d']))
      } finally {
        rmdir.mockRestore()
      }

      expect(readdirSync(root).sort()).toEqual(['a.txt', 'b.txt', 'docs'])
    })

    it('does not move a file through a folder replaced by a link to outside', async () => {
      await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })])
      const outside = linkOutside('docs')
      writeFileSync(join(outside, 'a.txt'), 'not the library')

      await folder.changes(changesOf([dir('dir:d', 'docs'), item('a', 'a.txt')]))

      expect(readFileSync(join(outside, 'a.txt'), 'utf8')).toBe('not the library')
      expect(readdirSync(root)).toEqual(['docs'])
    })

    it("writes a file's signature and its library into its identity when the library next names it, after Windows refused the write as the placeholder was made", async () => {
      const early = item('a', 'a.txt', { uploaded: false })
      const update = spyOn(windows.cloud, 'update').mockImplementationOnce(() => false)
      await start([early])
      update.mockRestore()
      expect(windows.of(abs('a.txt'))?.identity).toBe('a\nv1')

      await folder.changes(changesOf([early]))

      expect(windows.of(abs('a.txt'))?.identity.split('\n')).toEqual([
        'a',
        'v1',
        expect.any(String),
        'anchor-1',
      ])
    })

    it('stamps a file with no bytes with the library of the next rebuild when its stamp names none, as one written as the daemon went away does', async () => {
      const early = item('a', 'a.txt', { uploaded: false })
      await start([early])
      const file = windows.of(abs('a.txt'))!
      file.identity = file.identity.replace(/anchor-1$/, '')

      await folder.refresh()

      expect(file.identity.split('\n')).toEqual(['a', 'v1', expect.any(String), 'anchor-1'])
    })

    it('marks in sync a file whose version uploaded, after a restart found it with nothing to tell a save apart', async () => {
      const early = item('a', 'a.txt', { uploaded: false })
      const update = spyOn(windows.cloud, 'update').mockImplementationOnce(() => false)
      await start([early])
      update.mockRestore()

      await start([item('a', 'a.txt')])

      expect(windows.of(abs('a.txt'))).toMatchObject({ identity: 'a\nv1', inSync: true })
    })

    it('leaves out of sync a file saved to in the instant its uploaded version is marked in sync', async () => {
      await start([item('a', 'a.txt', { uploaded: false })])
      await read('a', 'a.txt', 'old!')
      saveDuringUpdate('saved as it uploaded')

      await folder.changes(changesOf([item('a', 'a.txt')]))

      expect(windows.of(abs('a.txt'))?.inSync).toBe(false)
      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('saved as it uploaded')
    })

    it('leaves out of sync a file written to in place with its size and time kept', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      const { atime, mtime } = statSync(abs('a.txt'))
      write('a.txt', 'new!')
      utimesSync(abs('a.txt'), atime, mtime)

      await folder.changes(changesOf([item('a', 'a.txt')]))
      await folder.changes(changesOf([item('a', 'a.txt', { contentVersion: 'v2' })]))

      expect(windows.of(abs('a.txt'))?.inSync).toBe(false)
      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('new!')
    })

    it("applies nothing from the library while the daemon is away, so a version it takes then is stamped with the next rebuild's library", async () => {
      const v2 = item('a', 'a.txt', { contentVersion: 'v2', uploaded: false })
      const v3 = item('a', 'a.txt', { contentVersion: 'v3', uploaded: false })
      await start([item('a', 'a.txt', { uploaded: false })])
      windows.open.add(abs('a.txt'))
      await folder.changes(changesOf([v2]))
      const before = windows.of(abs('a.txt'))?.identity
      folder.detach()

      windows.open.delete(abs('a.txt'))
      await event(Callback.closed, 'a', 'a.txt')
      await folder.changes(changesOf([v3]))
      expect(windows.of(abs('a.txt'))?.identity).toBe(before)

      library = [v3]
      await folder.refresh()
      expect(windows.of(abs('a.txt'))?.identity.split('\n')).toEqual([
        'a',
        'v3',
        expect.any(String),
        'anchor-1',
      ])
    })

    it("stamps a version taken as the daemon's link closes with the library it came from, so the file takes the next version after its bytes arrive", async () => {
      await start([item('a', 'a.txt', { uploaded: false })])
      const real = windows.cloud.update
      // The link closes while the file is given the version, part way through the step.
      const update = spyOn(windows.cloud, 'update').mockImplementation((...args) => {
        if (args[2]) folder.detach()
        return real(...args)
      })
      await folder.changes(
        changesOf([item('a', 'a.txt', { contentVersion: 'v2', uploaded: false })]),
      )
      update.mockRestore()
      await read('a', 'a.txt', 'new!')

      library = [item('a', 'a.txt', { contentVersion: 'v2', uploaded: false })]
      await folder.refresh()
      await folder.changes(changesOf([item('a', 'a.txt', { contentVersion: 'v3' })]))

      expect(windows.of(abs('a.txt'))).toMatchObject({ identity: 'a\nv3', hydrated: false })
    })

    describe('a held file the library stops showing as uploaded', () => {
      const stale = item('a', 'a.txt', { uploaded: false })

      beforeEach(async () => {
        await start([item('a', 'a.txt')])
        await read('a', 'a.txt', 'old!')
        await folder.changes(changesOf([stale]))
      })

      it('keeps its bytes when marked by Free up space', async () => {
        windows.of(abs('a.txt'))!.unpinned = true

        await folder.examine('a.txt')

        expect(windows.of(abs('a.txt'))).toMatchObject({ hydrated: true, inSync: false })
      })

      /** A reset replaces the library, which then lists the items it has under a new anchor. */
      const reset = (items: ProviderItem[]) => {
        library = items
        listedFrom = 'reset-1'
        return folder.refresh()
      }

      it.each<{ name: string; act: () => Promise<unknown>; kept: boolean }>([
        {
          name: 'is removed when the library drops it',
          act: () => folder.changes(changesOf([], ['a'])),
          kept: false,
        },
        {
          name: 'is removed when a rebuild against the same library drops it',
          act: () => {
            library = []
            return folder.refresh()
          },
          kept: false,
        },
        {
          name: 'keeps its bytes when a reset replaced the library and the new one lacks it',
          act: () => reset([]),
          kept: true,
        },
        {
          name: 'keeps its bytes through every rebuild after a reset',
          act: async () => {
            await reset([])
            await folder.refresh()
          },
          kept: true,
        },
        {
          name: 'keeps its bytes when a reset replaced the library and the new one has another version',
          act: () => reset([item('a', 'a.txt', { contentVersion: 'v2' })]),
          kept: true,
        },
        {
          name: 'keeps its bytes when a reset follows a restart, which reads the library from the file',
          act: async () => {
            await start([stale])
            await reset([])
          },
          kept: true,
        },
        {
          name: 'is removed when a rebuild against the same library drops it after a restart',
          act: async () => {
            await start([stale])
            library = []
            await folder.refresh()
          },
          kept: false,
        },
      ])('$name, and is kept at sign-out', async ({ act, kept }) => {
        expect(prune(windows.cloud, root)).toBe('unsent')

        await act()

        expect(windows.of(abs('a.txt'))?.hydrated === true).toBe(kept)
        if (kept) expect(readFileSync(abs('a.txt'), 'utf8')).toBe('old!')
      })

      it('applies nothing from a list the daemon was replaced part way through, as by a reset, and lists again', async () => {
        const before = windows.of(abs('a.txt'))?.identity
        whileListing = () => folder.detach()

        await expect(reset([])).rejects.toThrow('The daemon changed while the folder was listed')
        expect(windows.of(abs('a.txt'))?.identity).toBe(before)

        whileListing = undefined
        await folder.refresh()
        expect(readFileSync(abs('a.txt'), 'utf8')).toBe('old!')
      })

      it('is in sync again once the version uploads after a restart', async () => {
        await start([stale])

        await folder.changes(changesOf([item('a', 'a.txt')]))

        expect(windows.of(abs('a.txt'))).toMatchObject({ identity: 'a\nv1', inSync: true })
      })

      it("takes another device's version after a restart", async () => {
        await start([stale])

        await folder.changes(changesOf([item('a', 'a.txt', { contentVersion: 'v2' })]))

        expect(windows.of(abs('a.txt'))).toMatchObject({ identity: 'a\nv2', hydrated: false })
      })

      it('stays out of sync when saved to since', async () => {
        write('a.txt', 'saved here')
        await start([stale])

        await folder.changes(changesOf([item('a', 'a.txt')]))

        expect(windows.of(abs('a.txt'))?.inSync).toBe(false)
        expect(readFileSync(abs('a.txt'), 'utf8')).toBe('saved here')
      })
    })

    it('does not make a placeholder in a folder replaced by a link to outside', async () => {
      await start([dir('dir:d', 'docs')])
      const outside = linkOutside('docs')

      await folder.changes(changesOf([item('a', 'a.txt', { parentId: 'dir:d' })]))

      expect(readdirSync(outside)).toEqual([])
    })

    it('makes a placeholder for a file listed a page before the folder it is in', async () => {
      await start()

      await folder.changes(changesOf([item('a', 'a.txt', { parentId: 'dir:d' })]))
      await folder.changes(changesOf([dir('dir:d', 'docs')]))

      expect(readdirSync(abs('docs'))).toEqual(['a.txt'])
    })

    it('does not move a file over another that was made in the folder', async () => {
      await start([item('a', 'a.txt')])
      writeFileSync(abs('taken.txt'), 'made here')

      await folder.changes(changesOf([item('a', 'taken.txt')]))

      expect(readFileSync(abs('taken.txt'), 'utf8')).toBe('made here')
      expect(existsSync(abs('a.txt'))).toBe(true)
    })

    it('leaves out an item whose name holds a path separator or is `..`, with what is in it, and does not move a file to such a name', async () => {
      await start([
        item('a', 'a.txt'),
        item('x', '../escaped.txt'),
        item('b', 'sub\\b.txt'),
        item('c', '..'),
        dir('dir:d', 'x/y'),
        item('e', 'e.txt', { parentId: 'dir:d' }),
        item('ok', 'ok.txt'),
      ])

      await folder.changes(changesOf([item('a', '../../moved.txt')]))

      expect(readdirSync(root).sort()).toEqual(['a.txt', 'ok.txt'])
      expect(readdirSync(base).sort()).toEqual(['Sia Storage', 'handoff'])
    })

    it('removes an item the library no longer shows, with a folder and what is in it', async () => {
      await start([
        dir('dir:d', 'docs'),
        item('a', 'a.txt', { parentId: 'dir:d' }),
        item('b', 'b.txt'),
      ])

      await folder.changes(changesOf([], ['dir:d', 'a', 'b']))

      expect(readdirSync(root)).toEqual([])
      expect(calls).toEqual([])
    })

    describe('a pinned file held whole in a folder the library drops or renames', () => {
      const moveOut = (listed: ProviderItem[]) => folder.changes(changesOf(listed, ['dir:d']))

      it.each<{
        name: string
        /** What the library lists once the folder is gone. */
        listed: ProviderItem[]
        at: string
        act?: (listed: ProviderItem[]) => Promise<void>
        folderIdentity?: string
      }>([
        {
          name: 'keeps the bytes and the pin of a file moved out of a folder the library dropped',
          listed: [item('a', 'a.txt')],
          at: 'a.txt',
        },
        {
          name: 'keeps the bytes and the pin of a file moved from a folder the library dropped into a new one',
          listed: [item('a', 'a.txt', { parentId: 'dir:n' }), dir('dir:n', 'new')],
          at: 'new/a.txt',
        },
        {
          name: 'keeps a file whose folder the library dropped a page before it said where the file went',
          listed: [item('a', 'a.txt')],
          at: 'a.txt',
          act: async (listed) => {
            await folder.changes(changesOf([], ['dir:d']))
            expect(readdirSync(abs('docs'))).toEqual(['a.txt'])
            await folder.changes(changesOf(listed))
          },
        },
        {
          name: 'keeps the bytes and the pin of a file moved out of a deleted folder while a program held it open',
          listed: [item('a', 'a.txt')],
          at: 'a.txt',
          act: async (listed) => {
            await whileInUse(['renameSync', 'rmSync'], () => moveOut(listed))
            expect(readdirSync(root)).toEqual(['docs'])
            await event(Callback.closed, 'a', 'docs/a.txt')
          },
        },
        {
          name: 'keeps the files of a folder renamed to another case of its name while a program holds one open',
          listed: [dir('dir:D', 'Docs'), item('a', 'a.txt', { parentId: 'dir:D' })],
          at: 'docs/a.txt',
          folderIdentity: 'dir:D\ndir:D',
          act: async (listed) => {
            await whileInUse(['renameSync'], () => moveOut(listed), 'EPERM')
            await event(Callback.closed, 'a', 'docs/a.txt')
          },
        },
        {
          name: 'keeps the bytes and pins in a folder another device renamed to another case of its name',
          listed: [dir('dir:e', 'Docs'), item('a', 'a.txt', { parentId: 'dir:e' })],
          at: 'Docs/a.txt',
          folderIdentity: 'dir:e\ndir:e',
        },
        {
          name: 'keeps the bytes and pins in a folder another device renamed away and back',
          listed: [dir('dir:e', 'docs'), item('a', 'a.txt', { parentId: 'dir:e' })],
          at: 'docs/a.txt',
          folderIdentity: 'dir:e\ndir:e',
        },
        {
          name: 'keeps the bytes of a file moved out of a folder the library dropped while it was not running',
          listed: [item('a', 'a.txt')],
          at: 'a.txt',
          act: (listed) => start(listed),
        },
      ])(
        '$name, and through the next rebuild',
        async ({ listed, at, act = moveOut, folderIdentity }) => {
          await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })])
          await read('a', 'docs/a.txt', 'old!')
          windows.cloud.pin(abs('docs/a.txt'), true)
          const [top] = at.split('/')

          await act(listed)

          expect(readdirSync(root)).toEqual([top])
          expect(readFileSync(abs(at), 'utf8')).toBe('old!')
          expect(windows.of(abs(at))).toMatchObject({ hydrated: true, pinned: true })
          if (folderIdentity) expect(windows.of(abs(top))?.identity).toBe(folderIdentity)

          library = listed
          await folder.refresh()
          expect(windows.of(abs(at))).toMatchObject({ hydrated: true, pinned: true })
        },
      )
    })

    it('removes the dropped files of a dropped folder while another file in it waits to move out', async () => {
      await start([
        dir('dir:d', 'docs'),
        item('a', 'a.txt', { parentId: 'dir:d' }),
        item('b', 'b.txt', { parentId: 'dir:d' }),
      ])

      await whileInUse(['renameSync'], () =>
        folder.changes(changesOf([item('a', 'a.txt')], ['dir:d', 'b'])),
      )

      expect(readdirSync(abs('docs'))).toEqual(['a.txt'])
    })

    it("removes a dropped folder once a program's own file in it is gone", async () => {
      await start([dir('dir:d', 'docs')])
      writeFileSync(abs('docs/~lock'), 'a program made this')

      await folder.changes(changesOf([], ['dir:d']))
      expect(readdirSync(root)).toEqual(['docs'])
      rmSync(abs('docs/~lock'))
      await folder.examine(join('docs', '~lock'))

      expect(readdirSync(root)).toEqual([])
    })

    describe('a deleted file a program holds open', () => {
      beforeEach(async () => {
        await start([
          item('a', 'a.txt'),
          dir('dir:d', 'docs'),
          item('c', 'c.txt', { parentId: 'dir:d' }),
        ])
        await read('a', 'a.txt', 'old!')
        await whileInUse(['rmSync'], () =>
          folder.changes(changesOf([item('b', 'b.txt')], ['a', 'dir:d', 'c'])),
        )
      })

      it('stays, and the rest of the page is applied', () => {
        expect(readdirSync(root).sort()).toEqual(['a.txt', 'b.txt', 'docs'])
        expect(readdirSync(abs('docs'))).toEqual(['c.txt'])
      })

      it('is removed when the program closes it, with the folder it is in', async () => {
        await event(Callback.closed, 'a', 'a.txt')
        await event(Callback.closed, 'c', 'docs/c.txt')

        expect(readdirSync(root)).toEqual(['b.txt'])
      })

      it('is kept when the program saved to it before closing it', async () => {
        write('a.txt', 'saved after the delete')

        await event(Callback.closed, 'a', 'a.txt')

        expect(readFileSync(abs('a.txt'), 'utf8')).toBe('saved after the delete')
      })

      it('is removed by the next rebuild', async () => {
        library = [item('b', 'b.txt')]
        await folder.refresh()

        expect(readdirSync(root)).toEqual(['b.txt'])
      })
    })

    it('keeps a file saved here and never sent when the library drops it', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved here and never sent')
      calls.length = 0

      await folder.changes(changesOf([], ['a']))

      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('saved here and never sent')
      expect(calls).toEqual([])
    })
  })

  describe('reading a file', () => {
    it('serves the bytes from the daemon for the version the placeholder holds, and tells the daemon the folder changed', async () => {
      await start([item('a', 'a.txt', { size: 9 })])

      await read('a', 'a.txt', 'the bytes')

      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('the bytes')
      expect(called('fetchRange')).toEqual([['a', expect.any(String), 0, 9, 'v1', true]])
      expect(called('mountChanged')).toEqual([[]])
      expect(readdirSync(handoffDir)).toEqual([])
    })

    it('serves a read that asks for more bytes than the file has, and fails one that starts past its end', async () => {
      await start([item('a', 'a.txt', { size: 9 })])
      stored.set('a', Buffer.from('the bytes'))

      await event(Callback.fetch, 'a', 'a.txt', { length: 4096 })

      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('the bytes')
      expect(windows.failed).toEqual([])
      expect(called('fetchRange')).toHaveLength(1)

      await event(Callback.fetch, 'a', 'a.txt', { offset: 8192, length: 4096 })

      expect(windows.failed).toHaveLength(1)
    })

    it('fails the read when the daemon cannot serve it, and has nothing to tell the daemon', async () => {
      await start([item('a', 'a.txt')])
      fails.add('fetchRange')

      await event(Callback.fetch, 'a', 'a.txt', { length: 4 })

      expect(windows.failed).toHaveLength(1)
      expect(called('mountChanged')).toEqual([])
    })

    it('tells the daemon the folder changed when Windows frees a file', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'the bytes')
      calls.length = 0

      windows.of(abs('a.txt'))!.hydrated = false
      await event(Callback.dehydrated, 'a', 'a.txt')
      expect(called('mountChanged')).toEqual([[]])
    })

    it("does not write a version's bytes into a placeholder another version took meanwhile", async () => {
      await start([item('a', 'a.txt')])
      stored.set('a', Buffer.from('old!'))
      whileFetching = () =>
        folder.changes(changesOf([item('a', 'a.txt', { contentVersion: 'v2', size: 7 })]))

      await event(Callback.fetch, 'a', 'a.txt', { length: 4 })

      expect(windows.of(abs('a.txt'))).toMatchObject({ identity: 'a\nv2', hydrated: false })
      expect(readFileSync(abs('a.txt'))).toEqual(Buffer.alloc(7))
      expect(windows.failed).toHaveLength(1)
    })

    it('counts an opened file as used once, when the daemon can be told', async () => {
      await start([item('a', 'a.txt')])
      await event(Callback.opened, 'a', 'a.txt')
      await event(Callback.opened, 'a', 'a.txt')
      fails.add('touch')

      await expect(folder.touchOpened()).rejects.toThrow()
      fails.delete('touch')
      await folder.touchOpened()
      await folder.touchOpened()

      expect(called('touch')).toEqual([[['a']], [['a']]])
    })
  })

  describe("another device's new version", () => {
    const newer = item('a', 'a.txt', { contentVersion: 'v2', size: 7 })
    const failUpdate = () =>
      spyOn(windows.cloud, 'update').mockImplementation(() => {
        throw new Error('Windows failed the update')
      })

    it('empties a held file in place, keeps it the same file and tells the daemon the folder changed', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      const before = statSync(abs('a.txt')).ino
      calls.length = 0

      await folder.changes(changesOf([newer]))

      expect(statSync(abs('a.txt')).ino).toBe(before)
      expect(windows.of(abs('a.txt'))).toMatchObject({ identity: 'a\nv2', hydrated: false })
      expect(called('mountChanged')).toEqual([[]])
    })

    it('gives a file not held its new version and tells the daemon nothing', async () => {
      await start([item('a', 'a.txt')])

      await folder.changes(changesOf([newer]))

      expect(windows.of(abs('a.txt'))?.identity).toBe('a\nv2')
      expect(calls).toEqual([])
    })

    it.each<{
      name: string
      /** Whether the version the file holds has uploaded. */
      uploaded?: false
      /** Runs once the file is held whole, before the version arrives. */
      arrange?: () => void | Promise<void>
      arrive?: () => Promise<void>
      /** Runs once the version has arrived, before the checks. */
      then?: () => Promise<unknown>
      /** `newer` when the file takes the version, `kept` when it keeps the identity it had. */
      takes: 'newer' | 'kept'
      state?: Partial<Held>
      bytes?: string
      fetched?: true
    }>([
      {
        name: 'takes the version for a file whose own version has not uploaded',
        uploaded: false,
        takes: 'newer',
        state: { hydrated: false },
      },
      {
        name: "takes another device's version of a file made before its version uploaded, read, and found again after a restart",
        uploaded: false,
        arrange: () => start([item('a', 'a.txt', { uploaded: false })]),
        takes: 'newer',
        state: { hydrated: false },
      },
      {
        name: 'empties a held file whose version another device replaced while it was not running',
        arrive: () => start([newer]),
        takes: 'newer',
        state: { hydrated: false },
      },
      {
        name: 'takes the version when the file closes, after Windows failed the first try',
        arrange: () =>
          void spyOn(windows.cloud, 'update').mockImplementationOnce(() => {
            throw new Error('Windows failed the update')
          }),
        then: () => event(Callback.closed, 'a', 'a.txt'),
        takes: 'newer',
        state: { hydrated: false },
      },
      {
        name: 'waits for a program to close the file',
        arrange: () => void windows.open.add(abs('a.txt')),
        then: async () => {
          expect(windows.of(abs('a.txt'))?.identity).toBe('a\nv1')
          windows.open.clear()
          await event(Callback.closed, 'a', 'a.txt')
        },
        takes: 'newer',
        state: { hydrated: false },
      },
      {
        name: 'gives up a version waiting for the file to close once the library is back at the one it holds',
        arrange: () => void windows.open.add(abs('a.txt')),
        then: async () => {
          await folder.changes(changesOf([item('a', 'a.txt')]))
          windows.open.clear()
          await event(Callback.closed, 'a', 'a.txt')
        },
        takes: 'kept',
        state: { hydrated: true },
      },
      {
        name: 'leaves a file whose version has not uploaded out of sync with its bytes while a program holds it open',
        uploaded: false,
        arrange: () => void windows.open.add(abs('a.txt')),
        takes: 'kept',
        state: { inSync: false, hydrated: true },
      },
      {
        name: 'leaves a file whose version has not uploaded out of sync with its bytes when Windows fails to give it the version',
        uploaded: false,
        arrange: () => {
          const update = windows.cloud.update
          spyOn(windows.cloud, 'update')
            .mockImplementationOnce((...args) => update(...args))
            .mockImplementationOnce(() => {
              throw new Error('Windows failed the update')
            })
        },
        takes: 'kept',
        state: { inSync: false, hydrated: true },
      },
      {
        name: 'keeps a save made as a file whose version has not uploaded is about to take the version',
        uploaded: false,
        arrange: () => saveDuringUpdate('saved just before'),
        takes: 'kept',
        state: { inSync: false },
        bytes: 'saved just before',
      },
      {
        name: 'keeps a save made while the file is given the new version',
        arrange: () => saveDuringUpdate('saved meanwhile'),
        takes: 'kept',
        bytes: 'saved meanwhile',
      },
      {
        name: 'leaves a file saved here with its bytes',
        arrange: () => write('a.txt', 'edited here'),
        takes: 'kept',
        bytes: 'edited here',
      },
      {
        name: 'fetches a pinned file again after giving it the new version',
        arrange: () => void windows.cloud.pin(abs('a.txt'), true),
        takes: 'newer',
        state: { pinned: true },
        fetched: true,
      },
      {
        name: 'keeps a file pinned when giving it the new version fails',
        arrange: () => {
          windows.cloud.pin(abs('a.txt'), true)
          failUpdate()
        },
        takes: 'kept',
        state: { pinned: true },
      },
    ])(
      '$name',
      async ({
        uploaded,
        arrange,
        arrive = () => folder.changes(changesOf([newer])),
        then,
        takes,
        state,
        bytes,
        fetched,
      }) => {
        await start([item('a', 'a.txt', { uploaded: uploaded ?? true })])
        await read('a', 'a.txt', 'old!')
        const before = windows.of(abs('a.txt'))!.identity
        await arrange?.()

        await arrive()
        await then?.()

        expect(windows.of(abs('a.txt'))).toMatchObject({
          identity: takes === 'newer' ? 'a\nv2' : before,
          ...state,
        })
        expect(readFileSync(abs('a.txt'))).toEqual(
          takes === 'newer' ? Buffer.alloc(newer.size) : Buffer.from(bytes ?? 'old!'),
        )
        expect(windows.hydrations).toEqual(fetched ? [abs('a.txt')] : [])
      },
    )
  })

  describe('keeping a file on the PC and freeing it', () => {
    it.each([
      ['when it is marked', () => folder.examine('a.txt')],
      ['when the folder starts again', () => start([item('a', 'a.txt')])],
    ])(
      'fetches a file marked Always keep on this device that holds no bytes %s',
      async (_, act) => {
        await start([item('a', 'a.txt')])
        windows.cloud.pin(abs('a.txt'), true)

        await act()

        expect(windows.hydrations).toEqual([abs('a.txt')])
      },
    )

    it('removes the bytes of a file marked by Free up space, and tells the daemon', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      windows.of(abs('a.txt'))!.unpinned = true
      calls.length = 0

      await folder.examine('a.txt')

      expect(windows.of(abs('a.txt'))?.hydrated).toBe(false)
      expect(called('mountChanged')).toEqual([[]])
    })
  })

  describe("the daemon's questions over the mount link", () => {
    beforeEach(async () => {
      await start([item('held', 'held.txt'), item('kept', 'kept.txt'), item('cloud', 'cloud.txt')])
      await read('held', 'held.txt', 'held')
      await read('kept', 'kept.txt', 'kept')
      windows.cloud.pin(abs('kept.txt'), true)
      calls.length = 0
    })

    it('lists the files held whole, from the placeholders on disk before its first rebuild too', async () => {
      const again = createFolder({ root, handoffDir, cloud: windows.cloud, daemon })

      expect(((await folder.answer('list', [])) as string[]).sort()).toEqual(['held', 'kept'])
      expect(((await again.answer('list', [])) as string[]).sort()).toEqual(['held', 'kept'])
      expect(await again.answer('dehydrate', ['held'])).toEqual({ held: 'done' })
      expect(windows.of(abs('held.txt'))?.hydrated).toBe(false)
    })

    it('leaves out of a list a file still holding the version another device replaced', async () => {
      windows.open.add(abs('held.txt'))
      await folder.changes(changesOf([item('held', 'held.txt', { contentVersion: 'v2' })]))

      expect(await folder.answer('list', [])).toEqual(['kept'])
    })

    it('dehydrates a held file, refuses a pinned one, and has nothing to do for the rest', async () => {
      expect(await folder.answer('dehydrate', ['held', 'kept', 'cloud', 'gone'])).toEqual({
        held: 'done',
        kept: 'refused',
        cloud: 'done',
        gone: 'done',
      })
      expect(windows.of(abs('held.txt'))?.hydrated).toBe(false)
    })

    it('does not dehydrate a file reached through a folder replaced by a link to outside', async () => {
      await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })])
      const outside = linkOutside('docs')
      placeholder(join(outside, 'a.txt'), 'theirs')
      windows.of(join(outside, 'a.txt'))!.hydrated = true

      expect(await folder.answer('dehydrate', ['a'])).toEqual({ a: 'done' })
      expect(windows.of(join(outside, 'a.txt'))?.hydrated).toBe(true)
    })

    it('cannot hand a held file back yet, and says so for a file it does not hold', async () => {
      expect(await folder.answer('resend', ['held', 'cloud'])).toEqual({
        held: 'failed',
        cloud: 'not-hydrated',
      })
    })
  })

  describe('removing the folder on sign-out', () => {
    it('deletes everything the library holds, and the folder with it', async () => {
      await start([
        dir('dir:d', 'docs'),
        item('a', 'a.txt', { parentId: 'dir:d' }),
        item('b', 'b.txt'),
      ])
      await read('b', 'b.txt', 'old!')

      expect(prune(windows.cloud, root)).toBe('removed')
      expect(existsSync(root)).toBe(false)
    })

    it('leaves a file saved and never sent, a file that was never a placeholder, and their folders', async () => {
      await start([
        dir('dir:d', 'docs'),
        item('a', 'a.txt', { parentId: 'dir:d' }),
        item('b', 'b.txt'),
      ])
      await read('a', 'docs/a.txt', 'old!')
      // Written to with nothing examining the path, as a save moments before sign-out is.
      write('docs/a.txt', 'saved and never sent')
      writeFileSync(abs('report.tmp'), 'still being written')

      expect(prune(windows.cloud, root)).toBe('unsent')
      expect(readdirSync(root).sort()).toEqual(['docs', 'report.tmp'])
      expect(readFileSync(abs('docs/a.txt'), 'utf8')).toBe('saved and never sent')
    })

    it.each([
      {
        name: 'a library file a program has open',
        call: 'rmSync',
        path: 'docs/a.txt',
        code: 'EBUSY',
        busy: ['docs/a.txt'],
      },
      {
        name: 'a library file this user may not delete',
        call: 'rmSync',
        path: 'docs/a.txt',
        code: 'EPERM',
        busy: ['docs/a.txt'],
      },
      {
        name: 'a folder a terminal is in',
        call: 'rmdirSync',
        path: 'docs',
        code: 'EBUSY',
        busy: [],
      },
      {
        name: 'a folder this user cannot list',
        call: 'readdirSync',
        path: 'docs',
        code: 'EACCES',
        busy: [],
      },
      {
        name: 'a file already being deleted',
        call: 'lstatSync',
        path: 'docs/a.txt',
        code: 'EPERM',
        busy: [],
      },
    ] as const)(
      'answers busy for $name, beside a file never sent, and lists each library file to delete later',
      async ({ call, path, code, busy }) => {
        await start([
          dir('dir:d', 'docs'),
          item('a', 'a.txt', { parentId: 'dir:d' }),
          item('b', 'b.txt'),
        ])
        await read('a', 'docs/a.txt', 'old!')
        await read('b', 'b.txt', 'old!')
        write('b.txt', 'saved and never sent')
        const real = fs[call] as (p: string, o?: unknown) => void
        const failing = spyOn(fs, call).mockImplementation(((at: string, opts?: unknown) => {
          if (at === abs(path)) throw Object.assign(new Error('Windows refused'), { code })
          return real(at, opts)
        }) as never)
        const listed: string[] = []

        try {
          expect(prune(windows.cloud, root, root, null, listed)).toBe('busy')
        } finally {
          failing.mockRestore()
        }

        expect(listed).toEqual(busy.map(abs))
        expect(readdirSync(root).sort()).toEqual(['b.txt', 'docs'])
      },
    )

    it.each<{
      name: string
      late: () => void
      answer: ReturnType<typeof prune>
      left: string[] | null
    }>([
      {
        name: 'leaves a file made in a folder after the folder was listed',
        late: () => writeFileSync(abs('docs/late.txt'), 'made after the listing'),
        answer: 'unsent',
        left: ['late.txt'],
      },
      {
        name: 'takes a file gone after its folder was listed as removed',
        late: () => rmSync(abs('docs/a.txt')),
        answer: 'removed',
        left: null,
      },
    ])('$name', async ({ late, answer, left }) => {
      await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })])
      const list = fs.readdirSync
      const listing = spyOn(fs, 'readdirSync').mockImplementation(((path: string) => {
        const names = list(path)
        if (path === abs('docs')) late()
        return names
      }) as typeof fs.readdirSync)

      try {
        expect(prune(windows.cloud, root)).toBe(answer)
      } finally {
        listing.mockRestore()
      }

      expect(existsSync(abs('docs')) ? readdirSync(abs('docs')) : null).toEqual(left)
    })
  })

  describe('starting again over a folder that is already there', () => {
    it('finds its placeholders again, with the bytes they hold', async () => {
      await start([item('a', 'a.txt'), item('b', 'b.txt')])
      await read('a', 'a.txt', 'old!')

      await start([item('a', 'a.txt'), item('b', 'b.txt')])

      expect(readdirSync(root).sort()).toEqual(['a.txt', 'b.txt'])
      expect(windows.of(abs('a.txt'))).toMatchObject({ identity: 'a\nv1', hydrated: true })
      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('old!')
    })

    it.each<{ name: string; before: ProviderItem[]; between?: () => void; after: ProviderItem[] }>([
      {
        name: "takes the library's name for a file renamed while it was not running",
        before: [item('a', 'a.txt')],
        between: () => renameSync(abs('a.txt'), abs('renamed-here.txt')),
        after: [item('a', 'a.txt')],
      },
      {
        name: 'makes a placeholder for an item the library put where one it dropped was, while it was not running',
        before: [item('x', 'a.txt')],
        after: [item('y', 'a.txt')],
      },
      {
        name: 'removes the placeholder of an item the library dropped while it was not running',
        before: [item('y', 'a.txt'), item('b', 'b.txt')],
        after: [item('y', 'a.txt')],
      },
    ])('$name', async ({ before, between, after }) => {
      await start(before)
      between?.()

      await start(after)

      expect(shown()).toEqual({ 'a.txt': `${after[0].id}\nv1` })
    })

    it('rebuilds past an entry it cannot read, such as a link to nothing', async () => {
      symlinkSync(join(base, 'nowhere'), abs('dangling'))

      await start([item('a', 'a.txt')])

      expect(readdirSync(root).sort()).toEqual(['a.txt', 'dangling'])
    })

    it("keeps an item at the library's path when a copy of its placeholder is listed first", async () => {
      await start([item('b', 'b.txt')])
      // A program's backup of a placeholder is a placeholder with the same identity.
      placeholder(abs('a-backup.txt'), 'b\nv1')

      await start([item('b', 'b.txt')])
      await folder.changes(changesOf([item('b', 'b.txt', { contentVersion: 'v2' })]))

      expect(shown()).toEqual({ 'a-backup.txt': 'b\nv1', 'b.txt': 'b\nv2' })
      expect(calls).toEqual([])
    })

    it("lists an item held whole at the library's path when a copy of its placeholder is listed first", async () => {
      await start([item('b', 'b.txt')])
      await read('b', 'b.txt', 'old!')
      placeholder(abs('a-backup.txt'), 'b\nv1')

      await start([item('b', 'b.txt')])

      expect(await folder.answer('list', [])).toEqual(['b'])
    })

    it('leaves a folder linked in from outside, and what is in it, alone', async () => {
      const outside = linkOutside('linked')
      placeholder(join(outside, 'x.txt'), 'x\nv1')

      await start([item('a', 'a.txt')])
      expect(existsSync(join(outside, 'x.txt'))).toBe(true)

      expect(prune(windows.cloud, root)).toBe('unsent')
      expect(existsSync(join(outside, 'x.txt'))).toBe(true)
    })
  })
})
