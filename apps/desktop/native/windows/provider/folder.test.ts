import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ProviderBatch, ProviderItem } from '@siastorage/core/types'
import { library as coreLibrary, listItems, R, receive, journalOver } from './testing/randomPass'
import { Callback, type CloudEvent, type CloudFiles } from './cloudFiles'
import { createFolder, prune, signature } from './folder'
import type { JournalRecord } from './journal'
import { openAgreedState, type AgreedState, rowPaths } from './agreedState'

/*
 * The folder's logic against a real directory, with Windows stood in for by
 * `fakeCloud`. `daemon` answers `app.provider` and records each call.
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
  const ino = (path: string) => statSync(path, { bigint: true }).ino
  /** Each file's USN by reference number, 0 until it changes. */
  const usns = new Map<bigint, bigint>()
  /** Files a program wrote to since their last close record. */
  const unclosed = new Set<bigint>()
  /** Set to have every USN fail, as on a volume whose change journal is off. */
  const journal = { off: false }
  const usnOf = (path: string) =>
    existsSync(path) && !journal.off ? (usns.get(ino(path)) ?? 0n) : null
  /** A record in the change journal for the file, which moves its USN. */
  const record = (path: string) => void usns.set(ino(path), (usns.get(ino(path)) ?? 0n) + 1n)
  /** A program's write, which NTFS records only once until the file's next close record. */
  const programWrote = (path: string) => {
    if (!unclosed.has(ino(path))) record(path)
    unclosed.add(ino(path))
  }
  /** A program closing the file, recorded where it wrote since the last close record. */
  const programClosed = (path: string) => {
    if (unclosed.delete(ino(path))) record(path)
  }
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
    convert(path, identity, inSync, expected) {
      if (of(path)) throw new Error('Already a placeholder')
      if (expected != null && expected !== usnOf(path)) return false
      held.set(statSync(path, { bigint: true }).ino, {
        identity,
        inSync,
        hydrated: true,
        pinned: false,
        unpinned: false,
      })
      record(path)
      return true
    },
    update(path, placeholder, dehydrate = false, verify = false, expected) {
      const file = of(path)
      if (!file || (dehydrate && open.has(path)) || (verify && !file.inSync)) return false
      if (expected != null && expected !== usnOf(path)) return false
      if (dehydrate && file.pinned) throw new Error('The file is pinned')
      if (dehydrate && !file.inSync) throw new Error('The file is not in sync')
      Object.assign(file, { identity: placeholder.identity, inSync: placeholder.inSync })
      if (dehydrate) {
        file.hydrated = false
        fill(path, new Uint8Array(placeholder.size), placeholder.modifiedAt)
      }
      record(path)
      return true
    },
    dehydrate(path) {
      const file = of(path)
      if (!file || open.has(path)) return 'busy'
      if (file.pinned || !file.inSync) return 'refused'
      file.hydrated = false
      record(path)
      return 'done'
    },
    hydrate: (path) => void hydrations.push(path),
    usn(path) {
      if (usnOf(path) === null) return null
      // Taken by writing a close record.
      unclosed.delete(ino(path))
      record(path)
      return usnOf(path)
    },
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
      if (file) {
        Object.assign(file, { pinned, unpinned: false })
        record(path)
      }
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
  /** What the Recycle Bin does to what it takes: a plain file or folder, its placeholder gone. */
  const strip = (path: string) => {
    if (statSync(path).isDirectory()) for (const name of readdirSync(path)) strip(join(path, name))
    held.delete(ino(path))
  }
  return {
    cloud,
    of,
    strip,
    open,
    hydrations,
    failed,
    record,
    programWrote,
    programClosed,
    journal,
    at: (dir: string) => void (root = dir),
  }
}

/** The content version the daemon names bytes by. */
const versionOf = (bytes: string | Uint8Array) =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`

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
  /** What the folder and the library agreed on, in a file that outlives each folder `start` makes. */
  let agreed: AgreedState
  /** When the test began. A time the missed-changes pass sent since is the start's own, for a change the journal gives none. */
  let began = 0
  /** The bytes the daemon holds for a file, served to a read and replaced by a save. */
  let stored: Map<string, Buffer>
  let fails: Set<string>
  /** Runs while the daemon is answering a range, before it answers. */
  let whileFetching: (() => Promise<void>) | undefined
  /** Runs while the daemon is taking a new file, before it answers. */
  let whileCreating: (() => void) | undefined
  /** The item the daemon merges a renamed file into, when it does. */
  let mergedInto: string | undefined
  /** The content version of the file a rename is merged into, where not `v1`. */
  let mergedVersion: string | undefined
  /** The version that replaced a file's base, for the daemon to answer a write of the base's bytes as stale. */
  let staleOver: string | undefined
  /** Has the daemon answer bytes that are the stored version, unedited, with that version uploaded, as it does for a rewrite that changed nothing. */
  let unchangedIsUploaded = false
  /** Has the daemon name each version it takes by its hash, as the real one does, uploaded or not. */
  let hashed: { uploaded: boolean } | undefined
  /** Runs while the daemon is taking a save, before it answers. */
  let whileWriting: (() => void) | undefined
  /** Runs while the daemon is taking a rename, before it answers. */
  let whileRenaming: (() => void) | undefined
  /** The id the daemon gives the next file sent as new, where it is a new version of an item at that name. */
  let createdAs: string | undefined
  /** Another device's later version, for the daemon to keep bytes sent with a time as a past version behind. */
  let createdBehind: string | undefined
  /** The content version of each file in the library's trash by id, with the files a folder took there. */
  let inTrash: Map<string, string>
  /** Each item in the trash as it was when it went, which a restore puts back. */
  let trashedAs: Map<string, ProviderItem>
  /** Takes a staged file as the daemon does, leaving nothing in the handoff folder. */
  const take = (staged: string) => {
    const bytes = readFileSync(staged)
    rmSync(staged)
    return bytes
  }

  const abs = (rel: string) => join(root, rel)
  /**
   * The volume's change journal, stood in for in the tests that start over
   * a folder changed while the provider was not running, and null, as for a
   * volume with no journal, everywhere else. A test notes the records NTFS
   * would write as it changes the folder (`noted`), and the provider reads
   * them through the journal reader.
   */
  let records: JournalRecord[] | null = null
  /**
   * Notes NTFS's record of `reasons` for the file or folder at `rel`, which
   * can lead out of the folder, made at `time`: after a rename, a write or a
   * make, and before a delete.
   */
  const noted = (rel: string, reasons: number, time: number) =>
    records?.push({
      ref: String(statSync(abs(rel)).ino),
      parent: String(statSync(dirname(abs(rel))).ino),
      time,
      reasons,
    })
  /** Where the journal is now, as the provider's checkpoint reads it. */
  const position = () => ({ journal: '1', usn: String((records?.length ?? 0) + 1) })
  const called = (method: string) => calls.filter(([m]) => m === method).map(([, ...args]) => args)
  /**
   * Each call made to the daemon, in words: `create file dir:d/a.txt`, with
   * `at <time>`, or `at start` for the time the start began, for a put of
   * the missed-changes pass,
   * `write a over v1` with the version the bytes were edited from,
   * `rename a to b.txt`, `trash a`. A create or write that carries no
   * staged file says `without bytes`.
   */
  const told = () =>
    calls.map(([method, ...args]) => {
      const when = (t: unknown) =>
        typeof t === 'number' && t >= began && t <= Date.now() ? 'at start' : `at ${t}`
      const at = (parent: unknown, name: unknown) => (parent ? `${parent}/${name}` : `${name}`)
      const bytes = (staged: unknown) => (typeof staged === 'string' ? '' : ' without bytes')
      switch (method) {
        case 'create': {
          const timed = args[4] ? ` ${when((args[4] as { at: number }).at)}` : ''
          return `create ${args[2]} ${at(args[0], args[1])}${args[2] === 'dir' ? '' : bytes(args[3])}${timed}`
        }
        case 'write':
          return `write ${args[0]} over ${args[2]}${bytes(args[1])}`
        case 'rename':
          return `rename ${args[0]} to ${at(args[1], args[2])}`
        case 'applyBatch': {
          const { files, folders } = args[0] as ProviderBatch
          return [
            ...files.map(
              (f) => `${f.id} ${f.to === null ? 'deleted' : `to ${f.to}`} ${when(f.at)}`,
            ),
            ...folders.map(
              (f) => `${f.from} ${f.to === null ? 'deleted' : `to ${f.to}`} ${when(f.at)}`,
            ),
          ].join(', ')
        }
        default:
          return [method, ...args].join(' ')
      }
    })
  const event = (type: number, id: string, rel: string, over: Partial<CloudEvent> = {}) =>
    folder.handle({
      type,
      transferKey: 0n,
      requestKey: 0n,
      offset: 0,
      length: 0,
      identity: windows.of(abs(rel))?.identity ?? `${id}\nv1`,
      // Windows names a placeholder by its real path.
      path: join(realpathSync.native(root), rel),
      ...over,
    })

  async function daemon<T>(method: string, ...args: unknown[]): Promise<T> {
    calls.push([method, ...args])
    if (fails.has(method)) throw new Error(`${method} failed`)
    if (method === 'fetchRange') await whileFetching?.()
    if (method === 'create') whileCreating?.()
    if (method === 'write') whileWriting?.()
    if (method === 'rename') whileRenaming?.()
    const answer = (): unknown => {
      switch (method) {
        case 'list':
          whileListing?.()
          return { items: library, anchor: listedFrom }
        case 'create': {
          const [parentId, name, kind, staged] = args as [string | null, string, string, string?]
          // A file at a name the library has a file at is that file's next version.
          const there = library.find(
            (i) => i.kind === kind && i.name === name && i.parentId === parentId,
          )
          const id =
            createdAs ??
            (kind === 'dir' ? `dir:${name}` : (args[4] !== undefined && there?.id) || `new-${name}`)
          createdAs = undefined
          if (staged) stored.set(id, take(staged))
          const made =
            kind === 'dir'
              ? dir(id, name, { parentId })
              : item(id, name, { parentId, uploaded: false, contentVersion: 'local-1' })
          if (args[4] !== undefined && createdBehind) {
            const current = { ...made, contentVersion: createdBehind, uploaded: true }
            library = [...library.filter((i) => i.id !== id), current]
            return { ...current, stale: true }
          }
          // Bytes with their time, as the missed-changes pass sends them, are in the next list.
          if (args[4] !== undefined) library = [...library.filter((i) => i.id !== id), made]
          return made
        }
        case 'write': {
          const [id, staged] = args as [string, string]
          const bytes = take(staged)
          // Bytes that are the base version, unedited, after another version replaced it.
          if (staleOver && bytes.equals(stored.get(id) ?? Buffer.alloc(0))) {
            return { ...item(id, 'a.txt', { contentVersion: staleOver }), stale: true }
          }
          if (unchangedIsUploaded && bytes.equals(stored.get(id) ?? Buffer.alloc(0))) {
            return item(id, 'a.txt')
          }
          stored.set(id, bytes)
          if (hashed) return item(id, 'a.txt', { contentVersion: versionOf(bytes), ...hashed })
          return item(id, 'saved', {
            uploaded: false,
            contentVersion: `saved-${called('write').length}`,
          })
        }
        case 'rename': {
          const [id, parentId, name] = args as [string, string | null, string]
          // The next list has it where it went, as the file merged into where it merges.
          const renamed = item(mergedInto ?? id, name, {
            parentId,
            ...(mergedVersion && { contentVersion: mergedVersion }),
          })
          library = mergedInto
            ? [...library.filter((i) => i.id !== id && i.id !== mergedInto), renamed]
            : library.map((i) => (i.id === id ? { ...i, parentId, name } : i))
          return renamed
        }
        case 'applyBatch': {
          const { files, folders } = args[0] as ProviderBatch
          // The library as the batch leaves it, by path, with a folder made
          // where a file ends up in one it does not have.
          const pathOf = (i: ProviderItem): string => {
            const up = library.find((d) => d.id === i.parentId)
            return up ? `${pathOf(up)}/${i.name}` : i.name
          }
          const folderAt = (path: string): string | null => {
            if (path === '') return null
            const there = library.find((i) => i.kind === 'dir' && pathOf(i) === path)
            if (there) return there.id
            const name = path.slice(path.lastIndexOf('/') + 1)
            const made = dir(`dir:${name}`, name, {
              parentId: folderAt(path.slice(0, Math.max(path.lastIndexOf('/'), 0))),
            })
            library = [...library, made]
            return made.id
          }
          const place = (id: string, to: string | null) => {
            if (to === null) {
              library = library.filter(
                (i) =>
                  i.id !== id &&
                  !pathOf(i).startsWith(
                    `${pathOf(library.find((d) => d.id === id) ?? item(id, ''))}/`,
                  ),
              )
              return
            }
            const parentId = folderAt(to.slice(0, Math.max(to.lastIndexOf('/'), 0)))
            const name = to.slice(to.lastIndexOf('/') + 1)
            // Out of the trash, for a file put back.
            const binned = trashedAs.get(id)
            if (binned && inTrash.delete(id)) library = [...library, binned]
            library = library.map((i) => (i.id === id ? { ...i, parentId, name } : i))
          }
          for (const f of folders) {
            const there = library.find((i) => i.kind === 'dir' && pathOf(i) === f.from)
            if (there) place(there.id, f.to)
          }
          for (const f of files) place(f.id, f.to)
          return {
            files: files.map((f) =>
              library.some((i) => i.id === f.id) || f.to === null ? 'applied' : 'missing',
            ),
          }
        }
        case 'fetchRange': {
          const [id, dest, offset, length] = args as [string, string, number, number]
          const bytes = (stored.get(id) ?? Buffer.alloc(0)).subarray(offset, offset + length)
          // A daemon on Windows writes a range at the front of the handoff file.
          writeFileSync(dest, bytes)
          const size = stored.get(id)?.length ?? 0
          return { offset, bytes: bytes.length, item: item(id, 'served', { size }) }
        }
        case 'trash': {
          const [id] = args as [string]
          for (const gone of [id, ...library.filter((i) => i.parentId === id).map((i) => i.id)]) {
            const trashed = library.find((i) => i.id === gone) ?? item(gone, 'a.txt')
            inTrash.set(gone, trashed.contentVersion)
            trashedAs.set(gone, trashed)
          }
          return undefined
        }
        case 'restore': {
          const [id, version] = args as [string, string]
          const listed = library.find((i) => i.id === id)
          // A file with a live version is answered as it is, and nothing comes back.
          if (!inTrash.has(id)) return listed ?? null
          if (inTrash.get(id) !== version) return null
          inTrash.delete(id)
          // Back where it was deleted from, as the library restores it: at the
          // path of its folder, which a folder sent as new since has taken.
          const was = trashedAs.get(id)
          if (!was) return listed ?? item(id, 'restored', { contentVersion: version })
          const folder = was.parentId === null ? undefined : trashedAs.get(was.parentId)
          return { ...was, parentId: folder ? `dir:${folder.name}` : was.parentId }
        }
        default:
          return undefined
      }
    }
    const answered = answer() as (ProviderItem & { stale?: true }) | undefined
    // The next list has a file taken out of the trash as it came back.
    if (answered && method === 'restore') {
      library = [...library.filter((i) => i.id !== answered.id), answered]
    }
    // And what the daemon took: a new file or folder, and the version a save made.
    if (answered && (method === 'write' || (method === 'create' && args[4] === undefined))) {
      const { stale: _stale, ...taken } = answered
      const was = library.find((i) => i.id === taken.id)
      library = [
        ...library.filter((i) => i.id !== taken.id),
        was ? { ...was, contentVersion: taken.contentVersion, uploaded: taken.uploaded } : taken,
      ]
    }
    return answered as T
  }

  /**
   * Makes a folder over the folder on disk and the rows, as a provider that
   * starts does, reading the rows from their file again. `over` is the root
   * it is given.
   */
  function restart(over = root): ReturnType<typeof createFolder> {
    agreed?.close()
    agreed = openAgreedState(join(base, 'data', 'agreed.db'))
    folder = createFolder({
      root: over,
      handoffDir,
      cloud: windows.cloud,
      daemon,
      agreed,
      renameHoldMs: holdMs,
      journal: records ? journalOver(records) : undefined,
    })
    return folder
  }

  /** The `renameHoldMs` the folder was last started with. */
  let holdMs = 5

  /** Starts the folder over the library as listed, as the provider does when it connects. */
  async function start(items: ProviderItem[] = [], hold = 5): Promise<void> {
    library = items
    holdMs = hold
    restart()
    await folder.refresh()
    calls.length = 0
  }

  /** Waits for every step queued so far to end. A path with nothing at it is examined last, and changes nothing. */
  const settled = () => folder.examine('nothing here')

  /**
   * Waits out the hold on a file's rename, after which the daemon has been
   * told. The hold's timer is due before this one, so its step is queued by
   * the time this one's is.
   */
  const renamesSent = async () => {
    await Bun.sleep(holdMs + Math.min(holdMs, 10))
    await settled()
  }

  /** Reads a placeholder as a program does: Windows asks for the bytes, and the file is then whole. */
  async function read(id: string, rel: string, bytes: string): Promise<void> {
    stored.set(id, Buffer.from(bytes))
    await event(Callback.fetch, id, rel, { length: bytes.length })
  }

  /** Writes to a file in the folder as a program does. Windows marks a placeholder written to as not in sync. */
  function write(rel: string, text: string): void {
    writeHeldOpen(rel, text)
    windows.programClosed(abs(rel))
  }

  /** Writes to a file as `write` does, through a program that keeps it open until `windows.programClosed`. */
  function writeHeldOpen(rel: string, text: string): void {
    writeFileSync(abs(rel), text)
    windows.programWrote(abs(rel))
    const file = windows.of(abs(rel))
    if (file) file.inSync = false
  }

  /** Has `save` keep the file's size and time, so that its signature does not change. */
  const keepingSignature =
    (save: (rel: string, text: string) => void) => (rel: string, text: string) => {
      const before = signature(abs(rel))
      const { atime, mtime } = statSync(abs(rel))
      save(rel, text)
      utimesSync(abs(rel), atime, mtime)
      if (signature(abs(rel)) !== before) throw new Error('The write changed the signature')
    }

  /** Writes to a file as `write` does, keeping its size and time, so that its signature does not change. */
  const writeKeepingSignature = keepingSignature(write)

  /** A page of the change feed, which the library's next list follows too. */
  const changesOf = (items: ProviderItem[], deletedIds: string[] = []) => {
    const changed = new Set([...items.map((i) => i.id), ...deletedIds])
    library = [...library.filter((i) => !changed.has(i.id)), ...items]
    return pageOf(items, deletedIds)
  }
  const pageOf = (items: ProviderItem[], deletedIds: string[] = []) => ({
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
    code: string | ((path: string) => string) = 'EBUSY',
  ): Promise<T> {
    const spies = names.map((name) =>
      spyOn(fs, name).mockImplementation(((path: string) => {
        throw Object.assign(new Error('The file is in use'), {
          code: typeof code === 'string' ? code : code(path),
        })
      }) as never),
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

  /**
   * Makes Windows' next update of a placeholder run just after a program
   * saves `text` to `rel`, with `save`, which `writeKeepingSignature` can be.
   */
  function saveDuringUpdate(text: string, rel = 'a.txt', save = write): void {
    const update = windows.cloud.update
    spyOn(windows.cloud, 'update').mockImplementationOnce((...args) => {
      save(rel, text)
      return update(...args)
    })
  }

  /** Runs each of `acts`, in order, just before one of Windows' next updates of a placeholder. */
  function beforeUpdates(...acts: ((path: string) => void)[]): void {
    const update = windows.cloud.update
    const spy = spyOn(windows.cloud, 'update')
    for (const act of acts) {
      spy.mockImplementationOnce((path, ...rest) => {
        act(path)
        return update(path, ...rest)
      })
    }
  }

  /** What moves a file's USN and leaves its bytes as they are, as a pin does. */
  const moveUsn = (path: string) => windows.record(path)

  beforeEach(() => {
    began = Date.now()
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
    whileCreating = undefined
    mergedInto = undefined
    mergedVersion = undefined
    staleOver = undefined
    unchangedIsUploaded = false
    hashed = undefined
    whileWriting = undefined
    whileRenaming = undefined
    createdAs = undefined
    createdBehind = undefined
    inTrash = new Map()
    trashedAs = new Map()
    records = null
  })

  /**
   * Why a test ends with something outstanding on purpose, which the row
   * check after it skips. Set by `endsUnsettled`.
   */
  let unsettled: string | undefined
  const endsUnsettled = (why: string) => void (unsettled = why)

  /**
   * What the rows promise once nothing is outstanding: each placed row's
   * reference number is the file or folder at the row's path, and a file's
   * version is the one the library lists for it. Answers each row that breaks it.
   */
  function rowsDisagree(): string[] {
    const all = agreed.all()
    const pathOf = rowPaths(all)
    const wrong: string[] = []
    for (const row of all) {
      if (row.state !== 'placed') continue
      const rel = pathOf(row)
      const there = rel === undefined ? undefined : statSync(abs(rel), { throwIfNoEntry: false })
      if (String(there?.ino ?? '') !== row.ref) {
        wrong.push(
          `${row.id} at ${rel} has ref ${row.ref}, the path holds ${there?.ino ?? 'nothing'}`,
        )
      }
      const listed = library.find((i) => i.id === row.id)
      if (!row.directory && listed?.contentVersion !== row.version) {
        wrong.push(`${row.id} has version ${row.version}, the library ${listed?.contentVersion}`)
      }
    }
    return wrong
  }

  afterEach(async () => {
    // An examine a test left queued would otherwise run into the next test's calls.
    await folder?.examine('nothing here').catch(() => {})
    if (agreed && !unsettled) {
      await renamesSent().catch(() => {})
      expect(rowsDisagree()).toEqual([])
    }
    unsettled = undefined
    agreed?.close()
    agreed = undefined as unknown as AgreedState
    rmSync(base, { recursive: true, force: true })
  })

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
        act: () => Promise<unknown>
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
      expect(readdirSync(root)).toEqual([])
      expect(told()).toContain('a deleted at start')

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
          restart()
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
      // The watch sees the save.
      await folder.examine('a.txt')
      expect(stored.get('a')?.toString()).toBe('saved as it uploaded')
    })

    it('sends a save that kept its signature, made in the instant its uploaded version is marked in sync', async () => {
      await start([item('a', 'a.txt', { uploaded: false })])
      await read('a', 'a.txt', 'old!')
      saveDuringUpdate('new!', 'a.txt', writeKeepingSignature)
      calls.length = 0

      await folder.changes(changesOf([item('a', 'a.txt')]))
      expect(windows.of(abs('a.txt'))?.inSync).toBe(false)
      // The watch sees the save.
      await folder.examine('a.txt')

      expect(told()).toEqual(['write a over v1'])
      expect(stored.get('a')?.toString()).toBe('new!')
    })

    it('sends a save that kept its signature, made as a rewrite the daemon answers as uploaded is marked in sync', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      unchangedIsUploaded = true
      write('a.txt', 'old!')
      // To the second, as the fake's own writes leave it, so a write that keeps it can.
      utimesSync(abs('a.txt'), 1_700_000_000, 1_700_000_000)
      saveDuringUpdate('new!', 'a.txt', writeKeepingSignature)
      calls.length = 0

      await event(Callback.closed, 'a', 'a.txt')
      await folder.examine('a.txt')
      await settled()

      expect(windows.of(abs('a.txt'))?.inSync).toBe(false)
      expect(stored.get('a')?.toString()).toBe('new!')
    })

    it('marks a save in sync without sending it again, when the file is pinned while its bytes are sent', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      hashed = { uploaded: true }
      write('a.txt', 'new!')
      whileWriting = () => windows.cloud.pin(abs('a.txt'), true)
      calls.length = 0

      await folder.examine('a.txt')
      await settled()

      expect(told()).toEqual(['write a over v1'])
      expect(windows.of(abs('a.txt'))).toMatchObject({
        identity: `a\n${versionOf('new!')}`,
        inSync: true,
      })
    })

    it('sends a save once and stops trying to mark it while its USN moves before each mark and its bytes stay the same, then marks it at its next change', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      hashed = { uploaded: true }
      write('a.txt', 'new!')
      beforeUpdates(moveUsn, moveUsn, moveUsn)
      calls.length = 0

      await folder.examine('a.txt')

      expect(told()).toEqual(['write a over v1'])
      const held = windows.of(abs('a.txt'))
      expect(held?.inSync).toBe(false)
      // Naming its bytes as the daemon's, so that it is not taken for a save.
      expect(held?.identity.split('\n').slice(0, 3)).toEqual([
        'a',
        versionOf('new!'),
        signature(abs('a.txt')),
      ])

      await folder.examine('a.txt')

      expect(told()).toEqual(['write a over v1'])
      expect(windows.of(abs('a.txt'))).toMatchObject({
        identity: `a\n${versionOf('new!')}`,
        inSync: true,
      })
    })

    it('sends a save made after the marks were refused at the examine of that save', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      hashed = { uploaded: true }
      write('a.txt', 'one!')
      beforeUpdates(moveUsn, moveUsn, moveUsn)
      await folder.examine('a.txt')
      calls.length = 0

      write('a.txt', 'two!')
      await folder.examine('a.txt')

      expect(told()).toEqual([`write a over ${versionOf('one!')}`])
      expect(stored.get('a')?.toString()).toBe('two!')
    })

    it.each([
      { name: 'before the last mark', at: 2 },
      { name: 'before the write that leaves it out of sync once the marks are refused', at: 3 },
    ])(
      'sends a save that kept its signature, made after the bytes were last compared and $name',
      async ({ at }) => {
        await start([item('a', 'a.txt')])
        await read('a', 'a.txt', 'old!')
        hashed = { uploaded: true }
        write('a.txt', 'one!')
        // To the second, as the fake's own writes leave it, so a write that keeps it can.
        utimesSync(abs('a.txt'), 1_700_000_000, 1_700_000_000)
        const acts = [moveUsn, moveUsn, moveUsn, () => {}]
        acts[at] = () => writeKeepingSignature('a.txt', 'two!')
        beforeUpdates(...acts)
        calls.length = 0

        await folder.examine('a.txt')
        // The watch sees the save.
        await folder.examine('a.txt')

        expect(told()).toEqual(['write a over v1', `write a over ${versionOf('one!')}`])
        expect(stored.get('a')?.toString()).toBe('two!')
      },
    )

    it('leaves a save made while the one before it is sent to the next change, rather than sending it straight after', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      hashed = { uploaded: true }
      write('a.txt', 'one!')
      whileWriting = () => {
        whileWriting = undefined
        write('a.txt', 'two!')
      }
      calls.length = 0

      await folder.examine('a.txt')
      await settled()

      // A program that keeps writing would otherwise have each write sent as it lands.
      expect(told()).toEqual(['write a over v1'])
      expect(windows.of(abs('a.txt'))?.inSync).toBe(false)

      // The watch sees the save once the file has been quiet.
      await folder.examine('a.txt')

      expect(told()).toEqual(['write a over v1', `write a over ${versionOf('one!')}`])
      expect(stored.get('a')?.toString()).toBe('two!')
    })

    it('takes no USN of a file in sync, or of one whose version has not uploaded, when the library lists it', async () => {
      await start([item('a', 'a.txt'), item('b', 'b.txt', { uploaded: false }), item('c', 'c.txt')])
      await read('a', 'a.txt', 'aaa!')
      await read('b', 'b.txt', 'bbb!')
      await read('c', 'c.txt', 'ccc!')
      const usn = spyOn(windows.cloud, 'usn')

      await folder.changes(
        changesOf([
          item('a', 'a.txt'),
          item('b', 'b.txt', { uploaded: false }),
          item('c', 'c.txt', { contentVersion: 'v2' }),
        ]),
      )

      expect(usn).not.toHaveBeenCalled()
      expect(windows.of(abs('c.txt'))).toMatchObject({ identity: 'c\nv2', hydrated: false })
    })

    it.each([
      { name: 'uploaded', uploaded: true },
      { name: 'not uploaded yet', uploaded: false },
    ])(
      'sends a save that kept its signature, made through a file a program holds open while its previous save is sent and the daemon answers it $name',
      async ({ uploaded }) => {
        await start([item('a', 'a.txt')])
        await read('a', 'a.txt', 'old!')
        hashed = { uploaded }
        writeHeldOpen('a.txt', 'one!')
        // To the second, as the fake's own writes leave it, so a write that keeps it can.
        utimesSync(abs('a.txt'), 1_700_000_000, 1_700_000_000)
        whileWriting = () => {
          whileWriting = undefined
          keepingSignature(writeHeldOpen)('a.txt', 'two!')
        }
        calls.length = 0

        await folder.examine('a.txt')
        await settled()
        windows.programClosed(abs('a.txt'))
        await folder.examine('a.txt')
        await settled()

        expect(told()).toEqual(['write a over v1', `write a over ${versionOf('one!')}`])
        expect(stored.get('a')?.toString()).toBe('two!')
        expect(windows.of(abs('a.txt'))?.identity.split('\n')[1]).toBe(versionOf('two!'))
      },
    )

    it('marks an uploaded version in sync where Windows gives no USN', async () => {
      await start([item('a', 'a.txt', { uploaded: false })])
      await read('a', 'a.txt', 'old!')
      windows.journal.off = true

      await folder.changes(changesOf([item('a', 'a.txt')]))

      expect(windows.of(abs('a.txt'))).toMatchObject({ identity: 'a\nv1', inSync: true })
    })

    it('marks an uploaded version in sync without sending the file, when its USN moved since its bytes were checked but they did not change', async () => {
      await start([item('a', 'a.txt', { uploaded: false, contentVersion: versionOf('old!') })])
      await read('a', 'a.txt', 'old!')
      const update = windows.cloud.update
      spyOn(windows.cloud, 'update').mockImplementationOnce((path, ...rest) => {
        windows.cloud.pin(path, false)
        return update(path, ...rest)
      })
      calls.length = 0

      await folder.changes(changesOf([item('a', 'a.txt', { contentVersion: versionOf('old!') })]))
      await settled()

      expect(told()).toEqual([])
      expect(windows.of(abs('a.txt'))).toMatchObject({
        identity: `a\n${versionOf('old!')}`,
        inSync: true,
      })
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

      it.each<{ name: string; act: () => Promise<unknown>; kept: boolean; bytes?: string }>([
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
          name: 'keeps its bytes through every rebuild after a reset, sent to the new library as a new file',
          act: async () => {
            await reset([])
            library = [item('new-a.txt', 'a.txt', { uploaded: false, contentVersion: 'local-1' })]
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
          name: 'keeps a save made while the daemon was away when the daemon that comes back drops it',
          act: async () => {
            folder.detach()
            write('a.txt', 'saved while away')
            await folder.examine('a.txt')
            library = []
            await folder.refresh()
          },
          kept: true,
          bytes: 'saved while away',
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
      ])('$name, and is kept at sign-out', async ({ act, kept, bytes = 'old!' }) => {
        expect(prune(windows.cloud, root)).toBe('unsent')

        await act()

        expect(windows.of(abs('a.txt'))?.hydrated === true).toBe(kept)
        if (kept) expect(readFileSync(abs('a.txt'), 'utf8')).toBe(bytes)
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

      it('is sent as a save when saved to since', async () => {
        write('a.txt', 'saved here')
        calls.length = 0
        await folder.refresh()

        expect(called('create').map(([, name]) => name)).toEqual(['a.txt'])
        expect(readFileSync(abs('a.txt'), 'utf8')).toBe('saved here')
      })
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
      expect(readdirSync(base).sort()).toEqual(['Sia Storage', 'data', 'handoff'])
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

    describe('a deleted file a program holds open, or one Windows will not delete', () => {
      beforeEach(async () => {
        await start([
          item('a', 'a.txt'),
          dir('dir:d', 'docs'),
          item('c', 'c.txt', { parentId: 'dir:d' }),
        ])
        await read('a', 'a.txt', 'old!')
        await whileInUse(
          ['rmSync'],
          () => folder.changes(changesOf([item('b', 'b.txt')], ['a', 'dir:d', 'c'])),
          (path) => (path === abs('docs/c.txt') ? 'EPERM' : 'EBUSY'),
        )
      })

      it('stays, and the rest of the page is applied', () => {
        endsUnsettled('the files the library dropped wait for a program to close them')
        expect(readdirSync(root).sort()).toEqual(['a.txt', 'b.txt', 'docs'])
        expect(readdirSync(abs('docs'))).toEqual(['c.txt'])
        // Sent as new files, they would be back in the library.
        expect(called('create')).toEqual([])
      })

      it('is removed when the program closes it, with the folder it is in', async () => {
        await event(Callback.closed, 'a', 'a.txt')
        await event(Callback.closed, 'c', 'docs/c.txt')

        expect(readdirSync(root)).toEqual(['b.txt'])
      })

      it('is kept when the program saved to it before closing it', async () => {
        endsUnsettled('the file the library dropped in the folder waits for a program to close it')
        write('a.txt', 'saved after the delete')

        await event(Callback.closed, 'a', 'a.txt')

        expect(readFileSync(abs('a.txt'), 'utf8')).toBe('saved after the delete')
        expect(called('create').map(([, name]) => name)).toEqual(['a.txt'])
      })

      it('is removed by the next rebuild', async () => {
        library = [item('b', 'b.txt')]
        await folder.refresh()

        expect(readdirSync(root)).toEqual(['b.txt'])
      })
    })

    it.each([
      {
        name: 'in a page',
        drop: () => folder.changes(changesOf([], ['a'])),
        sends: [],
        sent: false,
      },
      {
        name: 'in a rebuild',
        drop: () => {
          library = []
          return folder.refresh()
        },
        sends: ['list workingset'],
        sent: false,
        // The missed-changes pass sends it, at the time the start began where there
        // is no journal, and lists the library again after.
        created: 'create file a.txt at start',
        then: ['list workingset'],
      },
      {
        name: 'in a rebuild against a library a reset replaced, once the save was sent and before it uploaded',
        drop: () => {
          library = []
          listedFrom = 'reset-1'
          return folder.refresh()
        },
        sends: ['list workingset'],
        sent: true,
      },
    ])(
      "sends as a new file one saved here and not uploaded when another device's delete or a reset drops it, and does not take it out of the trash ($name)",
      async ({
        drop,
        sends,
        sent,
        created = 'create file a.txt',
        then = [],
      }: {
        drop: () => Promise<unknown>
        sends: readonly string[]
        sent: boolean
        created?: string
        then?: readonly string[]
      }) => {
        await start([item('a', 'a.txt')])
        await read('a', 'a.txt', 'old!')
        write('a.txt', 'saved here and never sent')
        if (sent) await folder.examine('a.txt')
        // Another device's delete puts the file in the library's trash here too.
        inTrash.set('a', 'v1')
        calls.length = 0

        await drop()

        expect(told()).toEqual([...sends, created, ...then])
        expect(stored.get('new-a.txt')?.toString()).toBe('saved here and never sent')
        expect(windows.of(abs('a.txt'))?.identity).toStartWith('new-a.txt\nlocal-1\n')
      },
    )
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
      whileFetching = async () => {
        await folder.changes(changesOf([item('a', 'a.txt', { contentVersion: 'v2', size: 7 })]))
      }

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
      /**
       * `newer` when the file takes the version, `kept` when it keeps the
       * identity it had, and `saved` when it keeps its version and names no
       * signature, so that it reads as a save.
       */
      takes: 'newer' | 'kept' | 'saved'
      state?: Partial<Held>
      bytes?: string
      fetched?: true
      /** Why the test ends with something outstanding, which the row check skips. */
      unsettled?: string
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
        unsettled: 'the file waits for a program to close it before it takes the library version',
        uploaded: false,
        arrange: () => void windows.open.add(abs('a.txt')),
        takes: 'kept',
        state: { inSync: false, hydrated: true },
      },
      {
        name: 'leaves a file whose version has not uploaded out of sync with its bytes when Windows fails to give it the version',
        unsettled: 'the file waits for a program to close it before it takes the library version',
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
        unsettled: 'the save waits for the watch to examine the file',
        uploaded: false,
        arrange: () => saveDuringUpdate('saved just before'),
        takes: 'saved',
        state: { inSync: false },
        bytes: 'saved just before',
      },
      {
        name: 'keeps a save made while the file is given the new version',
        unsettled: 'the save waits for the watch to examine the file',
        arrange: () => saveDuringUpdate('saved meanwhile'),
        takes: 'kept',
        bytes: 'saved meanwhile',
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
        unsettled: 'the file waits for a program to close it before it takes the library version',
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
        unsettled,
      }) => {
        if (unsettled) endsUnsettled(unsettled)
        await start([item('a', 'a.txt', { uploaded: uploaded ?? true })])
        await read('a', 'a.txt', 'old!')
        const before = windows.of(abs('a.txt'))!.identity
        await arrange?.()

        await arrive()
        await then?.()

        expect(windows.of(abs('a.txt'))).toMatchObject({
          identity: { newer: 'a\nv2', kept: before, saved: 'a\nv1' }[takes],
          ...state,
        })
        expect(readFileSync(abs('a.txt'))).toEqual(
          takes === 'newer' ? Buffer.alloc(newer.size) : Buffer.from(bytes ?? 'old!'),
        )
        expect(windows.hydrations).toEqual(fetched ? [abs('a.txt')] : [])
      },
    )
    it("keeps and sends a save that kept its signature, made as a file whose version has not uploaded is marked in sync to take another device's version", async () => {
      await start([item('a', 'a.txt', { uploaded: false })])
      await read('a', 'a.txt', 'old!')
      saveDuringUpdate('new!', 'a.txt', writeKeepingSignature)
      calls.length = 0

      await folder.changes(changesOf([newer]))
      expect(windows.of(abs('a.txt'))).toMatchObject({ inSync: false, hydrated: true })
      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('new!')
      // The watch sees the save.
      await folder.examine('a.txt')

      expect(told()).toEqual(['write a over v1'])
      expect(stored.get('a')?.toString()).toBe('new!')
    })

    it.each([
      { name: 'written in place', save: () => write('a.txt', 'saved here') },
      {
        name: 'made by replacing the file',
        save: () => {
          rmSync(abs('a.txt'))
          writeFileSync(abs('a.txt'), 'saved here')
        },
      },
    ])(
      "sends a save made here before another device's version replaces the file, and keeps its bytes ($name)",
      async ({ save }) => {
        await start([item('a', 'a.txt')])
        await read('a', 'a.txt', 'old!')
        save()
        calls.length = 0

        await folder.changes(changesOf([newer]))

        expect(called('write')).toHaveLength(1)
        expect(stored.get('a')?.toString()).toBe('saved here')
        expect(readFileSync(abs('a.txt'), 'utf8')).toBe('saved here')
        expect(windows.of(abs('a.txt'))?.identity).toStartWith('a\nsaved-1\n')
      },
    )
  })

  describe('what is done in the folder', () => {
    /** A placeholder's identity followed by the signature of the bytes the daemon was sent. */
    const signed = (identity: string) => expect.stringMatching(new RegExp(`^${identity}\n.+`))

    /*
     * Steps a program, Windows and the watch take in the folder, for a table
     * row to list in order. Paths are under the folder.
     */
    type Step = () => unknown
    const mv =
      (from: string, to: string): Step =>
      () =>
        renameSync(abs(from), abs(to))
    const rm =
      (rel: string): Step =>
      () =>
        rmSync(abs(rel), { recursive: true })
    const mkdir =
      (rel: string): Step =>
      () =>
        mkdirSync(abs(rel), { recursive: true })
    /** A program makes a file that is not a placeholder. */
    const put =
      (rel: string, text = 'made here'): Step =>
      () =>
        writeFileSync(abs(rel), text)
    /** A program saves to a placeholder, which Windows marks out of sync. */
    const save =
      (rel: string, text: string): Step =>
      () =>
        write(rel, text)
    const renamed =
      (id: string, rel: string): Step =>
      () =>
        event(Callback.renamed, id, rel)
    const deleted =
      (id: string, rel: string): Step =>
      () =>
        event(Callback.deleted, id, rel, {
          identity: id.startsWith('dir:') ? `${id}\n${id}` : `${id}\nv1`,
        })
    const closed =
      (id: string, rel: string): Step =>
      () =>
        event(Callback.closed, id, rel)
    const rename = (id: string, from: string, to: string) => [mv(from, to), renamed(id, to)]
    const remove = (id: string, rel: string) => [rm(rel), deleted(id, rel)]
    /** To the Recycle Bin, which Windows calls back about as a delete. */
    const recycle = (id: string, rel: string) => [mv(rel, '../recycled'), deleted(id, rel)]
    const examine =
      (rel: string): Step =>
      () =>
        folder.examine(rel)
    /** Back from the Recycle Bin, and the watch examines it. */
    const putBack = (rel: string) => [mv('../recycled', rel), examine(rel)]
    /** The holds on renames and deletes end, and what they held is sent. */
    const holdsEnd: Step = () => renamesSent()
    /** The library's trash is emptied, and what it held is in the library no longer. */
    const emptyTrash: Step = () => {
      library = library.filter((i) => !inTrash.has(i.id))
      inTrash.clear()
    }
    const page =
      (items: ProviderItem[], deletedIds?: string[]): Step =>
      () =>
        folder.changes(changesOf(items, deletedIds))
    const rebuild: Step = () => folder.refresh()
    /** The provider quits and starts again over the same folder and library. */
    const restarted: Step = () => {
      folder.detach()
      return restart().refresh()
    }
    const run = async (...steps: (Step | Step[])[]) => {
      for (const step of steps.flat()) await step()
    }

    /** Runs `act` while Windows has no attributes for any path, as for one it cannot name. */
    async function unnamed(act: () => Promise<unknown>): Promise<void> {
      const attributes = spyOn(windows.cloud, 'attributes').mockImplementation(() => null)
      try {
        await act()
      } finally {
        attributes.mockRestore()
      }
    }

    /**
     * What a program and Windows do in the folder, and every call the daemon
     * gets for it. The folder starts over `items`, or one file `a.txt`, with
     * `held` read first so its bytes are on the PC: `a.txt` when `true`.
     */
    type Case = {
      name: string
      items?: ProviderItem[]
      held?: true | [id: string, rel: string]
      /** The folder's `renameHoldMs`, 5 unless a row's steps must all fall inside one hold. */
      hold?: number
      steps: (Step | Step[])[]
      /** Every call made to the daemon once the folder has started and `held` is read, in order, as `told` words them. */
      sends: string[]
      /** Every entry in the folder at the end, by path. */
      shows?: Record<string, string>
      /** The bytes the daemon holds at the end, by item id. */
      holds?: Record<string, string>
      /** Why the case ends with something outstanding, which the row check skips. */
      unsettled?: string
    }

    async function play({
      items = [item('a', 'a.txt')],
      held,
      hold,
      steps,
      sends,
      shows,
      holds,
      unsettled,
    }: Case) {
      if (unsettled) endsUnsettled(unsettled)
      await start(items, hold)
      if (held) {
        const [id, rel] = held === true ? ['a', 'a.txt'] : held
        await read(id, rel, 'old!')
      }
      calls.length = 0

      await run(...steps)

      expect(told()).toEqual(sends)
      if (shows) expect(shown()).toEqual(shows)
      for (const [id, bytes] of Object.entries(holds ?? {})) {
        expect(stored.get(id)?.toString()).toBe(bytes)
      }
    }

    it('sends a new file to the daemon and makes it a placeholder, out of sync until it uploads', async () => {
      await start()
      writeFileSync(abs('new.txt'), 'made here')

      await folder.examine('new.txt')

      expect(called('create')).toEqual([[null, 'new.txt', 'file', expect.any(String)]])
      expect(stored.get('new-new.txt')?.toString()).toBe('made here')
      expect(windows.of(abs('new.txt'))).toEqual({
        // The third line is the file's signature when its bytes were sent.
        identity: expect.stringMatching(/^new-new\.txt\nlocal-1\n.+/),
        inSync: false,
        hydrated: true,
        pinned: false,
        unpinned: false,
      })
    })

    it('sends a save as a new version once, and the placeholder takes the version', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved over')

      await event(Callback.closed, 'a', 'a.txt')
      await folder.examine('a.txt')

      expect(called('write')).toEqual([['a', expect.any(String), expect.any(String)]])
      expect(stored.get('a')?.toString()).toBe('saved over')
      expect(windows.of(abs('a.txt'))).toMatchObject({
        identity: expect.stringMatching(/^a\nsaved-1\n/),
        inSync: false,
      })
    })

    describe('which new files and folders are sent', () => {
      it.each<Case>([
        {
          name: 'sends a new folder before the file in it, and everything in a folder moved in',
          items: [],
          steps: [mkdir('docs/deep'), put('docs/deep/a.txt'), examine('docs')],
          sends: ['create dir docs', 'create dir dir:docs/deep', 'create file dir:deep/a.txt'],
        },
        {
          name: 'sends a file examined before the new folder holding it once',
          items: [],
          steps: [mkdir('docs'), put('docs/a.txt'), examine(join('docs', 'a.txt'))],
          sends: ['create dir docs', 'create file dir:docs/a.txt'],
        },
        {
          name: 'sends a folder made here once when a file is moved into it a moment later',
          steps: [mkdir('docs'), rename('a', 'a.txt', 'docs/a.txt'), examine('docs'), holdsEnd],
          sends: ['create dir docs', 'rename a to dir:docs/a.txt'],
        },
        {
          name: 'makes a folder the library dropped a library folder again for a file made in it',
          items: [dir('dir:d', 'docs')],
          steps: [put('docs/mine.txt'), page([], ['dir:d']), examine(join('docs', 'mine.txt'))],
          sends: ['create dir docs', 'create file dir:docs/mine.txt'],
          shows: { docs: 'dir:docs\ndir:docs', 'docs/mine.txt': signed('new-mine.txt\nlocal-1') },
        },
        {
          name: "leaves a program's lock and temporary files of any case alone, and the files Explorer keeps for itself, and sends a folder named like a temporary file",
          items: [],
          steps: [
            ...['~$report.docx', 'report.tmp', 'REPORT.TMP', 'movie.mp4.crdownload'].map((n) =>
              put(n),
            ),
            ...['movie.mp4.part', 'desktop.ini', 'Thumbs.db'].map((n) => put(n)),
            mkdir('build.tmp'),
            examine('build.tmp'),
            examine('REPORT.TMP'),
            () => folder.scan(),
          ],
          sends: ['create dir build.tmp'],
        },
        {
          name: 'removes a library item named like a temporary file when the library drops it',
          items: [item('t', 'notes.tmp')],
          steps: [page([], ['t'])],
          sends: [],
          shows: {},
        },
        {
          name: 'sends a write made to a new file while the daemon was taking it as a save',
          items: [],
          steps: [
            put('new.txt'),
            () =>
              (whileCreating = () => writeFileSync(abs('new.txt'), 'written to since, and longer')),
            examine('new.txt'),
            () => expect(windows.of(abs('new.txt'))?.inSync).toBe(false),
            examine('new.txt'),
          ],
          sends: ['create file new.txt', 'write new-new.txt over local-1'],
          holds: { 'new-new.txt': 'written to since, and longer' },
        },
      ])('$name', play)

      /**
       * Sends a folder docs made here with a.txt and b.txt in it, running
       * `meanwhile` as the daemon takes each create. The folder is the first.
       */
      async function sendNewDocs(meanwhile: () => void): Promise<void> {
        await start()
        mkdirSync(abs('docs'))
        writeFileSync(abs('docs/a.txt'), 'a')
        writeFileSync(abs('docs/b.txt'), 'b')
        whileCreating = meanwhile
        await folder.examine('docs')
        whileCreating = undefined
      }

      it('sends the files of a new folder that was renamed while they were being sent', async () => {
        await sendNewDocs(() => {
          // Renamed as the daemon takes the first file.
          if (called('create').length === 2) renameSync(abs('docs'), abs('papers'))
        })

        await event(Callback.renamed, 'dir:docs', 'papers')
        await renamesSent()

        expect(windows.of(abs('papers/a.txt'))?.identity).toStartWith('new-a.txt\n')
        expect(windows.of(abs('papers/b.txt'))?.identity).toStartWith('new-b.txt\n')
      })

      it('sends the rest of a folder moved in when the daemon refuses one file in it', async () => {
        await sendNewDocs(() => {
          // Refuses the first file.
          if (called('create').length === 2) throw new Error('The daemon refused the file')
        })

        expect(called('create')).toHaveLength(3)
        expect(stored.size).toBe(1)
      })

      it('makes a new folder a placeholder when its USN moves while the daemon takes it', async () => {
        await start()
        mkdirSync(abs('docs'))
        whileCreating = () => moveUsn(abs('docs'))

        await folder.examine('docs')

        expect(told()).toEqual(['create dir docs'])
        expect(windows.of(abs('docs'))?.inSync).toBe(true)
      })
    })

    it.each([
      {
        name: 'leaves no copy in the handoff folder when the daemon does not take a save, and sends it at the next change',
        method: 'write',
        id: 'a',
        arrange: async () => {
          await start([item('a', 'a.txt')])
          await read('a', 'a.txt', 'old!')
          write('a.txt', 'saved over')
        },
        rel: 'a.txt',
        bytes: 'saved over',
      },
      {
        name: 'leaves no copy in the handoff folder when the daemon does not take a new file, and sends it at the next change',
        method: 'create',
        id: 'new-new.txt',
        arrange: async () => {
          await start()
          writeFileSync(abs('new.txt'), 'made here')
        },
        rel: 'new.txt',
        bytes: 'made here',
      },
    ])('$name', async ({ method, id, arrange, rel, bytes }) => {
      await arrange()
      const placeholder = windows.of(abs(rel))?.identity
      fails.add(method)

      await expect(folder.examine(rel)).rejects.toThrow(`${method} failed`)
      expect(readdirSync(handoffDir)).toEqual([])
      expect(windows.of(abs(rel))?.identity).toBe(placeholder)

      fails.clear()
      await folder.examine(rel)
      expect(stored.get(id)?.toString()).toBe(bytes)
    })

    describe('a save a program makes by replacing the file', () => {
      /** A hold long enough for each row's steps to fall inside it. */
      const hold = 100
      /** `docs/a.txt` on the PC. */
      const inDocs: Pick<Case, 'items' | 'held' | 'hold'> = {
        items: [dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })],
        held: ['a', 'docs/a.txt'],
        hold,
      }
      /** Part of the hold passes, and what it queued is done. */
      const later =
        (part: number): Step =>
        async () => {
          await Bun.sleep(hold * part)
          await settled()
        }
      /**
       * A tenth of the hold passes, and what it queued is done. The steps
       * around it do not wait, so a timer the folder set for less than this
       * may not fire until here.
       */
      const meanwhile = later(0.1)
      /**
       * A save of `docs/a.txt` sent and not uploaded, then a swap save over it.
       * The stand-in daemon keeps only an item's newest bytes, as the real
       * one drops a replaced version that never uploaded, so the backup
       * `docs/a.txt~` holds the only copy of the first save.
       */
      const swapSaved = [
        save('docs/a.txt', 'first save'),
        examine('docs/a.txt'),
        rename('a', 'docs/a.txt', 'docs/a.txt~'),
        put('docs/a.txt', 'second save'),
        examine('docs/a.txt'),
        meanwhile,
      ]
      /** The same swap save, with the new file in place before the rename is called back. */
      const swapSavedFileFirst = [
        save('docs/a.txt', 'first save'),
        examine('docs/a.txt'),
        mv('docs/a.txt', 'docs/a.txt~'),
        put('docs/a.txt', 'second save'),
        renamed('a', 'docs/a.txt~'),
        meanwhile,
      ]
      const swapSent = ['write a over v1', 'write a over saved-1']
      /** The watch examines the backup, as it does each path a rename leaves. */
      const backupSeen = examine('docs/a.txt~')
      /** Another device trashes `docs`, and a page of the change feed drops it and `a`. */
      const docsTrashed: Step = () => {
        library = []
        return folder.changes(changesOf([], ['dir:d', 'a']))
      }
      const backupSent = ['create dir docs', 'create file dir:docs/a.txt~']
      const docsAgain = {
        docs: 'dir:docs\ndir:docs',
        'docs/a.txt~': signed('new-a.txt~\nlocal-1'),
      }
      const bothSaves = { a: 'second save', 'new-a.txt~': 'first save' }
      /** `a` in the library once the swap save is sent. */
      const swapped = item('a', 'a.txt', {
        parentId: 'dir:d',
        contentVersion: 'saved-2',
        uploaded: false,
      })
      /** Another device renames `docs` to `papers`, then trashes it, and the hold passes. */
      const papersTrashed = [page([dir('dir:d', 'papers'), swapped]), docsTrashed, holdsEnd]

      it.each<Case>([
        {
          name: 'sends a file a program wrote in place of the old one as a save of the same file',
          held: true,
          steps: [rm('a.txt'), put('a.txt'), deleted('a', 'a.txt')],
          sends: ['write a over v1'],
          shows: { 'a.txt': signed('a\nsaved-1') },
        },
        {
          name: 'sends a file swapped in for one renamed to a backup as a save of the same file',
          held: true,
          steps: [
            mv('a.txt', 'a.bak'),
            put('a.txt', 'swapped in'),
            renamed('a', 'a.bak'),
            remove('a', 'a.bak'),
          ],
          sends: ['write a over v1'],
          holds: { a: 'swapped in' },
        },
        {
          name: 'sends a file swapped in after the rename to a backup was called back as a save of the same file',
          held: true,
          steps: [
            rename('a', 'a.txt', 'a.bak'),
            put('a.txt', 'swapped in'),
            examine('a.txt'),
            // As the program does once the new file is in place.
            rm('a.bak'),
            holdsEnd,
          ],
          sends: ['write a over v1'],
          shows: { 'a.txt': signed('a\nsaved-1') },
          holds: { a: 'swapped in' },
        },
        {
          name: 'sends a swapped-in file as a save even when the backup was deleted first',
          held: true,
          steps: [
            rename('a', 'a.txt', 'a.bak'),
            remove('a', 'a.bak'),
            put('a.txt', 'swapped in'),
            examine('a.txt'),
            holdsEnd,
            save('a.txt', 'saved again'),
            closed('a', 'a.txt'),
          ],
          sends: ['write a over v1', 'write a over saved-1'],
          holds: { a: 'saved again' },
        },
        {
          name: 'sends a file moved in after the original was deleted as a save of the same file',
          held: true,
          steps: [remove('a', 'a.txt'), put('a.txt'), examine('a.txt'), holdsEnd],
          sends: ['write a over v1'],
        },
        {
          name: 'sends a file put in place of a deleted one as a save when the hold ends before the watch looks at it',
          held: true,
          steps: [remove('a', 'a.txt'), put('a.txt'), holdsEnd],
          sends: ['write a over v1'],
        },
        {
          name: 'sends a swap save of a file renamed a moment before as a save of that file',
          items: [item('a', 'x.txt')],
          held: ['a', 'x.txt'],
          steps: [
            rename('a', 'x.txt', 'doc.txt'),
            // The program swaps a new file in, and deletes its backup before the watch looks.
            rename('a', 'doc.txt', 'doc.bak'),
            remove('a', 'doc.bak'),
            put('doc.txt', 'swapped in'),
            examine('doc.txt'),
            holdsEnd,
          ],
          sends: ['write a over v1', 'rename a to doc.txt'],
          holds: { a: 'swapped in' },
        },
        ...[
          { to: '../recycled', how: 'moved out of the folder, as to the Recycle Bin' },
          { to: 'b.txt', how: 'renamed' },
        ].map(({ to, how }) => ({
          name: `leaves the file alone when the backup a swap save left with its identity is ${how}`,
          held: true as const,
          steps: [
            rename('a', 'a.txt', '~WRL0002.tmp'),
            put('a.txt', 'swapped in'),
            examine('a.txt'),
            holdsEnd,
            rename('a', '~WRL0002.tmp', to),
            holdsEnd,
          ],
          sends: ['write a over v1'],
          holds: { a: 'swapped in' },
        })),
        {
          name: 'sends a backup still there after a swap save as a new file',
          held: true,
          steps: [
            rename('a', 'a.txt', 'a.txt~'),
            put('a.txt', 'swapped in'),
            examine('a.txt'),
            holdsEnd,
          ],
          sends: ['write a over v1', 'create file a.txt~'],
          holds: { 'new-a.txt~': 'old!', a: 'swapped in' },
        },
        {
          name: 'sends the backup of a swap save as a new file once the hold passes when another device trashes its folder inside the hold',
          ...inDocs,
          steps: [...swapSaved, backupSeen, docsTrashed, holdsEnd],
          sends: [...swapSent, ...backupSent],
          shows: docsAgain,
          holds: bothSaves,
        },
        ...[
          { how: 'a rebuild', steps: [rebuild] },
          { how: 'a restart', steps: [restarted] },
        ].map(({ how, steps }) => ({
          name: `keeps the backup of a swap save and sends it as a new file when ${how} inside the hold finds its folder dropped`,
          ...inDocs,
          steps: [...swapSaved, () => void (library = []), ...steps, holdsEnd],
          sends: [...swapSent, 'list workingset', ...backupSent],
          shows: docsAgain,
          holds: bothSaves,
        })),
        {
          name: 'leaves the backup of a swap save where it is, naming no item, when another device renames its folder and trashes it inside the hold',
          ...inDocs,
          steps: [...swapSaved, papersTrashed],
          sends: swapSent,
          shows: { papers: 'dir:d\ndir:d', 'papers/a.txt~': '\nsaved-1' },
          holds: { a: 'second save' },
        },
        {
          name: 'sends the backup of a swap save left in a folder another device renamed and trashed at the next rebuild',
          ...inDocs,
          steps: [...swapSaved, papersTrashed, rebuild],
          sends: [
            ...swapSent,
            'list workingset',
            'create dir papers',
            'create file dir:papers/a.txt~',
          ],
          shows: {
            papers: 'dir:papers\ndir:papers',
            'papers/a.txt~': signed('new-a.txt~\nlocal-1'),
          },
          holds: bothSaves,
        },
        {
          name: 'sends nothing more, and lets the folder go, when another device trashes it and the program deletes the backup inside the hold',
          ...inDocs,
          steps: [...swapSaved, docsTrashed, backupSeen, remove('a', 'docs/a.txt~'), holdsEnd],
          sends: swapSent,
          shows: {},
          holds: { a: 'second save' },
        },
        {
          name: 'sends nothing for the backup of a swap save the watch examines inside the hold before the program deletes it',
          ...inDocs,
          steps: [...swapSaved, backupSeen, remove('a', 'docs/a.txt~'), holdsEnd],
          sends: swapSent,
          shows: { docs: 'dir:d\ndir:d', 'docs/a.txt': signed('a\nsaved-2') },
          holds: { a: 'second save' },
        },
        {
          name: 'sends the backup as a new file once the hold passes when the new file was in place before the rename was called back and another device trashes its folder inside the hold',
          ...inDocs,
          steps: [...swapSavedFileFirst, docsTrashed, holdsEnd],
          sends: [...swapSent, ...backupSent],
          shows: docsAgain,
          holds: bothSaves,
        },
        {
          name: 'sends nothing for the backup the watch examines inside the hold before the program deletes it, when the new file was in place before the rename was called back',
          ...inDocs,
          steps: [...swapSavedFileFirst, backupSeen, remove('a', 'docs/a.txt~'), holdsEnd],
          sends: swapSent,
          holds: { a: 'second save' },
        },
        {
          name: "sends nothing for the backup of a second swap save made inside the first one's hold, when the program deletes it before its own hold passes",
          ...inDocs,
          steps: [
            ...swapSaved,
            later(0.4),
            remove('a', 'docs/a.txt~'),
            rename('a', 'docs/a.txt', 'docs/a.txt~'),
            put('docs/a.txt', 'third save'),
            examine('docs/a.txt'),
            // Past the end of the first swap's hold, inside the second's.
            later(0.65),
            remove('a', 'docs/a.txt~'),
            holdsEnd,
          ],
          sends: [...swapSent, 'write a over saved-2'],
          holds: { a: 'third save' },
        },
        {
          name: 'keeps the item, with the first save for its newest bytes, when the program undoes its swap save inside the hold',
          ...inDocs,
          steps: [
            ...swapSaved,
            remove('a', 'docs/a.txt'),
            mv('docs/a.txt~', 'docs/a.txt'),
            examine('docs/a.txt'),
            holdsEnd,
          ],
          sends: [...swapSent, 'write a over saved-2'],
          shows: { docs: 'dir:d\ndir:d', 'docs/a.txt': signed('a\nsaved-3') },
          holds: { a: 'first save' },
        },
        {
          name: 'keeps the item when the folder is read past the end of the hold after the program undoes its swap save near that end',
          ...inDocs,
          steps: [
            ...swapSaved,
            later(0.7),
            remove('a', 'docs/a.txt'),
            mv('docs/a.txt~', 'docs/a.txt'),
            // Past the end of the swap's hold, before the delete is sent.
            later(0.5),
            examine('docs/a.txt'),
            holdsEnd,
          ],
          sends: [...swapSent, 'write a over saved-2'],
          holds: { a: 'first save' },
        },
        {
          name: 'keeps the item when the program undoes its swap save and the folder is not read before the delete is due',
          ...inDocs,
          steps: [
            ...swapSaved,
            remove('a', 'docs/a.txt'),
            mv('docs/a.txt~', 'docs/a.txt'),
            holdsEnd,
          ],
          sends: [...swapSent, 'write a over saved-2'],
          holds: { a: 'first save' },
        },
        {
          name: "keeps the item when the daemon's link closes and opens again after the program undoes its swap save",
          ...inDocs,
          steps: [
            ...swapSaved,
            remove('a', 'docs/a.txt'),
            mv('docs/a.txt~', 'docs/a.txt'),
            () => void (library = [dir('dir:d', 'docs'), swapped]),
            // The library answers the put's folder with the one it has.
            () => void (createdAs = 'dir:d'),
            () => folder.detach(),
            rebuild,
            holdsEnd,
          ],
          // The comparison at the reconnect puts the bytes as the item's next version.
          sends: [
            ...swapSent,
            'list workingset',
            'create dir docs',
            'create file dir:d/a.txt at start',
            'list workingset',
          ],
          holds: { a: 'first save' },
        },
        {
          name: 'keeps the item when the program undoes its swap save after a rebuild inside the hold',
          ...inDocs,
          steps: [
            ...swapSaved,
            () => void (library = [dir('dir:d', 'docs'), swapped]),
            rebuild,
            remove('a', 'docs/a.txt'),
            mv('docs/a.txt~', 'docs/a.txt'),
            examine('docs/a.txt'),
            holdsEnd,
          ],
          sends: [...swapSent, 'list workingset', 'write a over saved-2'],
          holds: { a: 'first save' },
        },
        {
          name: 'sends the backup of a swap save once, after the hold, when a rebuild inside the hold finds the library unchanged',
          ...inDocs,
          steps: [
            ...swapSaved,
            () => void (library = [dir('dir:d', 'docs'), swapped]),
            rebuild,
            // A file made inside the hold, which is sent before the backup.
            put('docs/b.txt'),
            examine('docs/b.txt'),
            holdsEnd,
          ],
          sends: [
            ...swapSent,
            'list workingset',
            'create file dir:d/b.txt',
            'create file dir:d/a.txt~',
          ],
          holds: { ...bothSaves, 'new-b.txt': 'made here' },
        },
        {
          name: 'sends the backup of a swap save as a new file once the hold passes when a rebuild inside the hold fails to list the library',
          ...inDocs,
          steps: [
            ...swapSaved,
            () => fails.add('list'),
            () => folder.refresh().catch(() => {}),
            () => fails.delete('list'),
            holdsEnd,
          ],
          sends: [...swapSent, 'list workingset', 'create file dir:d/a.txt~'],
          holds: bothSaves,
        },
        {
          name: 'lets a folder another device trashed inside the hold go with the backup of an uploaded version, whose bytes the library has',
          ...inDocs,
          steps: [
            rename('a', 'docs/a.txt', 'docs/a.txt~'),
            put('docs/a.txt', 'second save'),
            examine('docs/a.txt'),
            meanwhile,
            docsTrashed,
            holdsEnd,
          ],
          sends: ['write a over v1'],
          shows: {},
          holds: { a: 'second save' },
        },
        {
          name: 'lets a folder another device trashed go where the trash arrives before the swap save is seen',
          ...inDocs,
          steps: [
            save('docs/a.txt', 'first save'),
            examine('docs/a.txt'),
            rename('a', 'docs/a.txt', 'docs/a.txt~'),
            put('docs/a.txt', 'second save'),
            docsTrashed,
            examine('docs/a.txt'),
            holdsEnd,
          ],
          sends: swapSent,
          shows: {},
        },
      ])('$name', play)

      it('leaves another file alone that is at the backup path by the time a late rename callback is handled', async () => {
        endsUnsettled('the folder is never told of the rename that moved b.txt')
        await start([item('a', 'a.txt'), item('b', 'b.txt')], hold)
        await read('a', 'a.txt', 'aaa!')
        await read('b', 'b.txt', 'bbb!')
        // Saves that have not uploaded, so both files are out of sync.
        write('a.txt', 'a saved')
        await folder.examine('a.txt')
        write('b.txt', 'b saved')
        await folder.examine('b.txt')
        calls.length = 0
        renameSync(abs('a.txt'), abs('x.txt'))
        renameSync(abs('x.txt'), abs('y.txt'))
        renameSync(abs('b.txt'), abs('x.txt'))
        writeFileSync(abs('a.txt'), 'new a')
        await event(Callback.renamed, 'a', 'x.txt', { identity: 'a\nsaved-1' })

        expect(windows.of(abs('x.txt'))?.identity.split('\n')[0]).toBe('b')
      })

      it('sends a library file at the backup name the backup once, as its new version, when a swap save replaces it', async () => {
        await start([item('a', 'f.txt'), item('b', 'f.txt.bak')], hold)
        await read('a', 'f.txt', 'aaa!')
        await read('b', 'f.txt.bak', 'bbb!')
        calls.length = 0
        renameSync(abs('f.txt'), abs('f.txt.bak'))
        writeFileSync(abs('f.txt'), 'new a')
        await event(Callback.deleted, 'b', 'f.txt.bak', { identity: 'b\nv1' })
        await event(Callback.renamed, 'a', 'f.txt.bak', { identity: 'a\nv1' })
        await renamesSent()

        expect(told()).toEqual(['write b over v1', 'write a over v1'])
      })

      it('trashes a file renamed to a held backup name and deleted there, without waiting for the hold', async () => {
        await start([item('a', 'a.txt')], hold)
        await read('a', 'a.txt', 'old!')
        write('a.txt', 'first save')
        await folder.examine('a.txt')
        calls.length = 0
        renameSync(abs('a.txt'), abs('a.txt~'))
        await event(Callback.renamed, 'a', 'a.txt~')
        writeFileSync(abs('a.txt'), 'second save')
        await folder.examine('a.txt')
        // The program deletes its backup, and the person renames the saved
        // file to the backup's name and deletes it, all inside the hold.
        rmSync(abs('a.txt~'))
        renameSync(abs('a.txt'), abs('a.txt~'))
        await event(Callback.renamed, 'a', 'a.txt~')
        rmSync(abs('a.txt~'))
        await event(Callback.deleted, 'a', 'a.txt~', { identity: 'a\nsaved-2' })
        await folder.examine('a.txt~')
        // The daemon's link closes and opens again inside the hold.
        folder.detach()
        await folder.refresh()

        expect(told()).toEqual(['write a over saved-1', 'trash a', 'list workingset'])
      })

      it('lets a folder another device trashed go with a backup under a scratch name left in it', async () => {
        await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })], hold)
        await read('a', 'docs/a.txt', 'old!')
        write('docs/a.txt', 'first save')
        await folder.examine('docs/a.txt')
        calls.length = 0
        renameSync(abs('docs/a.txt'), abs('docs/~WRL0001.tmp'))
        writeFileSync(abs('docs/a.txt'), 'second save')
        await event(Callback.renamed, 'a', 'docs/~WRL0001.tmp')
        library = []
        await folder.changes(changesOf([], ['dir:d', 'a']))
        await renamesSent()

        expect(shown()).toEqual({})
      })
    })

    it.each<{ name: string; steps: (Step | Step[])[]; open?: boolean }>([
      {
        name: 'takes the current version when a file swapped in holds the replaced version, unedited',
        steps: [rename('a', 'a.txt', 'a.bak'), put('a.txt', 'old!'), examine('a.txt')],
      },
      {
        name: 'takes the current version when the bytes it sends are the version another device replaced',
        steps: [
          async () => expect(await folder.answer('resend', ['a'])).toEqual({ a: 'asked' }),
          settled,
        ],
      },
      {
        name: "takes the current version when a program wrote the replaced version's bytes into the file again",
        steps: [save('a.txt', 'old!'), examine('a.txt')],
      },
      {
        name: "keeps the replaced version's bytes out of sync, as the daemon's in this library, while a program holds the file open",
        steps: [save('a.txt', 'old!'), () => void windows.open.add(abs('a.txt')), examine('a.txt')],
        open: true,
      },
    ])('$name', async ({ name, steps, open }) => {
      if (open)
        endsUnsettled(
          'the file waits for a program to close it before it takes the library version',
        )
      await play({
        name,
        held: true,
        steps: [() => (staleOver = 'v2'), ...steps],
        sends: open ? ['write a over v1'] : ['write a over v1', 'mountChanged'],
      })

      const file = windows.of(abs('a.txt'))
      if (!open) expect(file).toMatchObject({ identity: 'a\nv2', hydrated: false })
      else {
        expect(file).toMatchObject({ inSync: false, hydrated: true })
        expect(file?.identity.split('\n')).toEqual(['a', 'v1', expect.any(String), 'anchor-1'])
      }
    })

    it('sends a save that kept its signature, made while the daemon takes bytes it answers as the replaced version', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      staleOver = 'v2'
      write('a.txt', 'old!')
      // To the second, as the fake's own writes leave it, so a write that keeps it can.
      utimesSync(abs('a.txt'), 1_700_000_000, 1_700_000_000)
      whileWriting = () => {
        whileWriting = undefined
        writeKeepingSignature('a.txt', 'new!')
      }
      calls.length = 0

      await folder.examine('a.txt')
      // The watch sees the save.
      await folder.examine('a.txt')

      expect(told()).toEqual(['write a over v1', 'write a over v1'])
      expect(stored.get('a')?.toString()).toBe('new!')
      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('new!')
    })

    it('sends nothing while the daemon is away, and the next rebuild sends the save', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      staleOver = 'v2'
      folder.detach()

      write('a.txt', 'old!')
      await folder.examine('a.txt')
      expect(called('write')).toEqual([])
      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('old!')

      await folder.refresh()
      expect(called('create')).toHaveLength(1)
    })

    describe('renames, sent in the order they were made', () => {
      it.each<Case>([
        {
          name: 'sends nothing for its own move of a file for the library, so a second move made within the hold stays',
          steps: [
            () => folder.changes(changesOf([item('a', 'b.txt')])),
            renamed('a', 'b.txt'),
            () => folder.changes(changesOf([item('a', 'c.txt')])),
            holdsEnd,
          ],
          sends: [],
          shows: { 'c.txt': 'a\nv1' },
        },
        {
          name: 'tells the daemon of a rename to a name that starts with two dots',
          steps: [rename('a', 'a.txt', '..report.txt'), holdsEnd],
          sends: ['rename a to ..report.txt'],
        },
        {
          name: 'tells the daemon of each name of a file renamed twice within the hold, in order',
          steps: [rename('a', 'a.txt', 'b.txt'), rename('a', 'b.txt', 'c.txt'), holdsEnd],
          sends: ['rename a to b.txt', 'rename a to c.txt'],
        },
        {
          name: 'tells the daemon of two files trading names through a third in the order it happened',
          items: [item('x', 'a.txt'), item('y', 'b.txt')],
          steps: [
            rename('x', 'a.txt', 't.txt'),
            rename('y', 'b.txt', 'a.txt'),
            rename('x', 't.txt', 'b.txt'),
            holdsEnd,
          ],
          sends: ['rename x to t.txt', 'rename y to a.txt', 'rename x to b.txt'],
        },
        {
          name: 'keeps a rename made here when the library names the file again before it is sent',
          steps: [rename('a', 'a.txt', 'b.txt'), page([item('a', 'a.txt')]), holdsEnd],
          sends: ['rename a to b.txt'],
          shows: { 'b.txt': 'a\nv1' },
        },
        {
          name: 'sends a rename and a new file when a file with no bytes is renamed and a new one takes its name',
          steps: [rename('a', 'a.txt', 'b.txt'), put('a.txt'), examine('a.txt'), holdsEnd],
          sends: ['rename a to b.txt', 'create file a.txt'],
          shows: { 'b.txt': 'a\nv1', 'a.txt': signed('new-a.txt\nlocal-1') },
        },
        {
          name: 'sends a rename and a new file when the callback for a renamed file with no bytes comes after the new file',
          steps: [
            mv('a.txt', 'b.txt'),
            put('a.txt'),
            renamed('a', 'b.txt'),
            examine('a.txt'),
            holdsEnd,
          ],
          sends: ['rename a to b.txt', 'create file a.txt'],
        },
        {
          name: 'sends a new file only after the renames of the files that had its name before it',
          items: [item('x', 'log.1'), item('y', 'log')],
          steps: [
            rename('x', 'log.1', 'log.2'),
            rename('y', 'log', 'log.1'),
            put('log'),
            examine('log'),
          ],
          sends: ['rename x to log.2', 'rename y to log.1', 'create file log'],
        },
        {
          name: 'tells the daemon of a folder renamed after a file was moved into it, the file first',
          items: [dir('dir:d', 'docs'), item('a', 'a.txt')],
          steps: [rename('a', 'a.txt', 'docs/a.txt'), rename('dir:d', 'docs', 'papers')],
          sends: ['rename a to dir:d/a.txt', 'rename dir:d to papers'],
        },
        {
          name: 'tells the daemon of a folder renamed when a new folder already has its old name',
          items: [dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })],
          steps: [mv('docs', 'papers'), mkdir('docs'), renamed('dir:d', 'papers')],
          sends: ['rename dir:d to papers'],
        },
        {
          name: 'follows a renamed folder, so a file in it is still found',
          items: [dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })],
          held: ['a', 'docs/a.txt'],
          steps: [
            rename('dir:d', 'docs', 'papers'),
            save('papers/a.txt', 'saved after the rename'),
            examine(join('papers', 'a.txt')),
          ],
          sends: ['rename dir:d to papers', 'write a over v1'],
          holds: { a: 'saved after the rename' },
        },
        {
          name: 'tells the daemon of a file moved out of a folder before that folder is deleted',
          items: [dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })],
          steps: [rename('a', 'docs/a.txt', 'a.txt'), remove('dir:d', 'docs'), holdsEnd],
          sends: ['rename a to a.txt', 'trash dir:d'],
        },
        {
          name: 'trashes a file moved into a folder that is then deleted',
          items: [dir('dir:d', 'docs'), item('a', 'a.txt')],
          // Windows calls back once, for the folder. The daemon trashes the file with it.
          steps: [rename('a', 'a.txt', 'docs/a.txt'), recycle('dir:d', 'docs'), holdsEnd],
          sends: ['rename a to dir:d/a.txt', 'trash dir:d'],
        },
        {
          name: 'sends a rename and does not take a folder made at the old path for a save',
          steps: [
            rename('a', 'a.txt', 'c.txt'),
            mkdir('a.txt'),
            () => fails.add('create'),
            holdsEnd,
          ],
          sends: ['rename a to c.txt'],
        },
        {
          name: 'sends a rename whose callback comes after a folder took the old name',
          held: true,
          steps: [mv('a.txt', 'b.txt'), mkdir('a.txt'), renamed('a', 'b.txt'), holdsEnd],
          sends: ['rename a to b.txt'],
        },
        {
          name: 'does not take another item moved to the old path of a renamed file for a save of it',
          unsettled: "b's rename has no callback, so it is left to the next rebuild",
          items: [item('a', 'a.txt'), item('b', 'b.txt')],
          held: ['b', 'b.txt'],
          steps: [mv('a.txt', 'c.txt'), mv('b.txt', 'a.txt'), renamed('a', 'c.txt'), holdsEnd],
          sends: ['rename a to c.txt'],
          shows: { 'c.txt': 'a\nv1', 'a.txt': 'b\nv1' },
        },
        {
          name: 'leaves a renamed file alone when its new path is examined before its callback',
          unsettled: "the rename's callback never comes, so it is left to the next rebuild",
          held: true,
          steps: [mv('a.txt', 'b.txt'), examine('b.txt')],
          sends: [],
          shows: { 'b.txt': 'a\nv1' },
        },
        {
          name: 'does not trash a renamed file whose close is handled after the rename happened',
          steps: [mv('a.txt', 'b.txt'), closed('a', 'a.txt'), renamed('a', 'b.txt'), holdsEnd],
          sends: ['rename a to b.txt'],
        },
        {
          name: 'keeps the entry at the file when the daemon refuses a rename, so a save there is still sent',
          unsettled: 'the daemon refused the rename, which the next start sends',
          held: true,
          steps: [
            () => fails.add('rename'),
            rename('a', 'a.txt', 'b.txt'),
            holdsEnd,
            save('b.txt', 'saved after the rename'),
            examine('b.txt'),
          ],
          sends: ['rename a to b.txt', 'write a over v1'],
        },
        {
          name: 'takes the id the daemon answers a rename with, when it merges the file into another',
          held: true,
          steps: [
            () => (mergedInto = 'merged'),
            rename('a', 'a.txt', 'b.txt'),
            holdsEnd,
            save('b.txt', 'saved after the merge'),
            examine('b.txt'),
          ],
          sends: ['rename a to b.txt', 'write merged over v1'],
          shows: { 'b.txt': signed('merged\nsaved-1') },
        },
        {
          name: 'sends a save that kept its signature, made as a renamed file is merged into another, rather than marking it in sync',
          held: true,
          steps: [
            () => (mergedInto = 'merged'),
            mv('a.txt', 'b.txt'),
            () => saveDuringUpdate('new!', 'b.txt', writeKeepingSignature),
            renamed('a', 'b.txt'),
            holdsEnd,
            examine('b.txt'),
          ],
          sends: ['rename a to b.txt', 'write merged over v1'],
          holds: { merged: 'new!' },
        },
        {
          name: 'sends a rename still on hold before the folder is rebuilt, so the rebuild keeps it',
          steps: [rename('a', 'a.txt', 'b.txt'), rebuild, holdsEnd],
          sends: ['rename a to b.txt', 'list workingset'],
          shows: { 'b.txt': 'a\nv1' },
        },
        {
          name: 'removes a folder the library drops after a file was moved over another file in it',
          items: [
            dir('dir:d', 'docs'),
            item('b', 'b.txt', { parentId: 'dir:d' }),
            item('a', 'b.txt'),
          ],
          steps: [
            () => (mergedInto = 'b'),
            rename('a', 'b.txt', 'docs/b.txt'),
            holdsEnd,
            page([], ['dir:d', 'b']),
          ],
          sends: ['rename a to dir:d/b.txt'],
          shows: {},
        },
        {
          name: 'tells the daemon of a rename when the folder is reached through a link',
          steps: [
            async () => {
              const linked = join(base, 'linked')
              symlinkSync(root, linked)
              restart(linked)
              await folder.refresh()
              calls.length = 0
            },
            rename('a', 'a.txt', 'b.txt'),
            holdsEnd,
          ],
          sends: ['rename a to b.txt'],
        },
      ])('$name', play)

      it("names a merged file's bytes as the daemon's when the merge's marks are refused with its bytes unchanged, so they are not sent again", async () => {
        await start([item('a', 'a.txt')])
        await read('a', 'a.txt', 'old!')
        mergedInto = 'merged'
        mergedVersion = versionOf('old!')
        beforeUpdates(moveUsn, moveUsn, moveUsn)
        calls.length = 0

        await run(rename('a', 'a.txt', 'b.txt'), holdsEnd)
        expect(windows.of(abs('b.txt'))?.inSync).toBe(false)
        await run(examine('b.txt'), examine('b.txt'))

        expect(told()).toEqual(['rename a to b.txt'])
        expect(windows.of(abs('b.txt'))).toMatchObject({
          identity: `merged\n${versionOf('old!')}`,
          inSync: true,
        })
      })
    })

    describe('when a file is trashed, and when it is not', () => {
      it.each<Case>([
        {
          name: 'trashes a deleted file, and a deleted folder with the files in it, whose deletes Windows makes first',
          items: [
            dir('dir:d', 'docs'),
            item('a', 'a.txt', { parentId: 'dir:d' }),
            item('b', 'b.txt'),
          ],
          steps: [
            remove('b', 'b.txt'),
            rm('docs'),
            deleted('a', join('docs', 'a.txt')),
            deleted('dir:d', 'docs'),
          ],
          // A folder's trash goes once the trashes queued before it have, save
          // its own files', which the folder's trash takes.
          sends: ['trash b', 'trash dir:d'],
        },
        {
          name: 'trashes a file moved into a folder on its own when the folder is deleted before the move is sent',
          items: [
            dir('dir:d', 'docs'),
            item('a', 'a.txt', { parentId: 'dir:d' }),
            item('x', 'x.txt'),
          ],
          steps: [
            rename('x', 'x.txt', join('docs', 'x.txt')),
            rm('docs'),
            deleted('x', join('docs', 'x.txt')),
            deleted('a', join('docs', 'a.txt')),
            deleted('dir:d', 'docs'),
          ],
          // The library still has x at the top of the folder, so the folder's
          // trash would leave it there.
          sends: ['trash x', 'trash dir:d'],
        },
        {
          name: 'trashes a file renamed and then deleted when nothing takes its place',
          steps: [rename('a', 'a.txt', 'b.txt'), remove('a', 'b.txt'), holdsEnd],
          sends: ['trash a'],
        },
        {
          name: 'trashes a file Windows calls back about as moved out of the folder',
          steps: [
            mv('a.txt', '../a.txt'),
            () => event(Callback.renamed, 'a', 'a.txt', { path: join(base, 'a.txt') }),
            holdsEnd,
          ],
          sends: ['trash a'],
        },
        {
          name: 'trashes a file the watch finds gone from the folder',
          steps: [mv('a.txt', '../a.txt'), examine('a.txt'), holdsEnd],
          sends: ['trash a'],
        },
        {
          name: 'trashes a file whose delete is still on hold when the folder is rebuilt',
          steps: [remove('a', 'a.txt'), () => (library = []), rebuild],
          sends: ['trash a', 'list workingset'],
          shows: {},
        },
        {
          name: 'trashes a new file deleted while the daemon was taking it, and the library does not bring it back',
          items: [],
          steps: [
            put('new.txt'),
            () => (whileCreating = () => rmSync(abs('new.txt'))),
            examine('new.txt'),
            page([item('new-new.txt', 'new.txt', { uploaded: false })]),
            holdsEnd,
          ],
          sends: ['create file new.txt', 'trash new-new.txt'],
          shows: {},
        },
        {
          name: 'sends a delete the daemon refused again by the rebuild the next page calls for',
          steps: [
            () => fails.add('trash'),
            remove('a', 'a.txt'),
            holdsEnd,
            () => fails.delete('trash'),
            page([]),
          ],
          sends: [
            'trash a',
            'list workingset',
            'a deleted at start',
            'list workingset',
            'list workingset',
            'mountChanged',
          ],
          shows: {},
        },
        {
          name: 'neither sends a new file nor trashes a file at a path Windows cannot name',
          steps: [
            put('new.txt'),
            () =>
              unnamed(async () => {
                await folder.examine('new.txt')
                await folder.examine('a.txt')
                await renamesSent()
              }),
          ],
          sends: [],
        },
        {
          name: 'sends a file found gone that a rebuild finds renamed as a rename',
          steps: [mv('a.txt', 'b.txt'), examine('a.txt'), rebuild, holdsEnd],
          sends: ['list workingset', 'a to b.txt at start', 'list workingset', 'list workingset'],
          shows: { 'b.txt': 'a\nv1' },
        },
        {
          name: 'sends a file renamed while callbacks were lost as a rename',
          steps: [
            mv('a.txt', 'b.txt'),
            // As the provider's loop does: the callbacks it took, then the paths that changed.
            () => Promise.all([folder.handle('dropped'), folder.examine('a.txt')]),
          ],
          sends: [
            'list workingset',
            'a to b.txt at start',
            'list workingset',
            'list workingset',
            'mountChanged',
          ],
          shows: { 'b.txt': 'a\nv1' },
        },
        {
          name: 'sends a rename whose callback carries no path by the rebuild it calls for',
          steps: [
            mv('a.txt', 'b.txt'),
            () => event(Callback.renamed, 'a', 'b.txt', { path: '' }),
            examine('a.txt'),
          ],
          sends: [
            'list workingset',
            'a to b.txt at start',
            'list workingset',
            'list workingset',
            'mountChanged',
          ],
          shows: { 'b.txt': 'a\nv1' },
        },
      ])('$name', play)
    })

    describe('a delete undone, or a file put back from the Recycle Bin', () => {
      it('keeps an empty folder put back from the Recycle Bin after its delete was sent, where the daemon refuses it as a new folder until the next rebuild', async () => {
        await start([dir('dir:d', 'docs')])
        await run(recycle('dir:d', 'docs'), holdsEnd)
        windows.strip(join(base, 'recycled'))
        library = []
        fails.add('create')
        await run(putBack('docs')).catch(() => {})
        fails.delete('create')

        await folder.refresh()

        expect(Object.keys(shown())).toEqual(['docs'])
        expect(called('create')).toContainEqual([null, 'docs', 'dir'])
      })

      it.each<Case>([
        {
          name: 'keeps a file with no bytes whose delete is undone before the daemon was told',
          steps: [recycle('a', 'a.txt'), putBack('a.txt'), holdsEnd],
          sends: [],
          shows: { 'a.txt': 'a\nv1' },
        },
        {
          name: 'keeps a file whose delete is undone before the daemon was told',
          held: true,
          steps: [
            recycle('a', 'a.txt'),
            putBack('a.txt'),
            holdsEnd,
            save('a.txt', 'saved after the undo'),
            examine('a.txt'),
          ],
          sends: ['write a over v1'],
          holds: { a: 'saved after the undo' },
        },
        {
          name: "takes another device's version that came while a delete was on hold, when the delete is undone",
          steps: [
            recycle('a', 'a.txt'),
            page([item('a', 'a.txt', { contentVersion: 'v2' })]),
            putBack('a.txt'),
            holdsEnd,
          ],
          sends: [],
          shows: { 'a.txt': 'a\nv2' },
        },
        {
          name: 'tells the daemon the last name of a file renamed twice and deleted, when the delete is undone',
          held: true,
          steps: [
            rename('a', 'a.txt', 'b.txt'),
            rename('a', 'b.txt', 'c.txt'),
            recycle('a', 'c.txt'),
            putBack('c.txt'),
            holdsEnd,
          ],
          sends: ['rename a to b.txt', 'rename a to c.txt'],
        },
        {
          name: 'takes a file put back with its bytes after its delete was sent out of the trash',
          held: true,
          steps: [
            recycle('a', 'a.txt'),
            holdsEnd,
            putBack('a.txt'),
            () => expect(readFileSync(abs('a.txt'), 'utf8')).toBe('old!'),
          ],
          // The daemon dropped its record of the copy here with the trash.
          sends: ['trash a', 'restore a v1', 'mountChanged'],
          shows: { 'a.txt': 'a\nv1' },
        },
        {
          name: 'takes a file put back with no bytes after its delete was sent out of the trash',
          steps: [recycle('a', 'a.txt'), holdsEnd, putBack('a.txt')],
          sends: ['trash a', 'restore a v1'],
          shows: { 'a.txt': 'a\nv1' },
        },
        {
          name: 'keeps a file put back after another device took it out of the trash',
          steps: [recycle('a', 'a.txt'), holdsEnd, () => inTrash.delete('a'), putBack('a.txt')],
          sends: ['trash a', 'restore a v1'],
          shows: { 'a.txt': 'a\nv1' },
        },
        {
          name: 'sends a file put back with its bytes as a new file once the trash was emptied',
          held: true,
          steps: [
            recycle('a', 'a.txt'),
            holdsEnd,
            emptyTrash,
            putBack('a.txt'),
            () => expect(readFileSync(abs('a.txt'), 'utf8')).toBe('old!'),
          ],
          sends: ['trash a', 'restore a v1', 'create file a.txt'],
          shows: { 'a.txt': signed('new-a.txt\nlocal-1') },
        },
        {
          name: 'sends the move of a file put back into another folder than the one it was deleted from',
          items: [dir('dir:d', 'docs'), item('a', 'a.txt')],
          steps: [
            recycle('a', 'a.txt'),
            holdsEnd,
            mv('../recycled', 'docs/a.txt'),
            examine('docs/a.txt'),
          ],
          sends: ['trash a', 'restore a v1', 'rename a to dir:d/a.txt'],
          shows: { docs: 'dir:d\ndir:d', 'docs/a.txt': 'a\nv1' },
        },
        {
          name: "takes another device's version that became current while the file was deleted, when it is put back",
          steps: [
            recycle('a', 'a.txt'),
            holdsEnd,
            () => void trashedAs.set('a', item('a', 'a.txt', { contentVersion: 'v2' })),
            putBack('a.txt'),
          ],
          sends: ['trash a', 'restore a v1'],
          shows: { 'a.txt': 'a\nv2' },
        },
        {
          name: 'sends what is queued before taking a file out of the trash, so a name the queue frees is free for it',
          items: [item('a', 'a.txt'), item('b', 'b.txt')],
          steps: [recycle('a', 'a.txt'), holdsEnd, rename('b', 'b.txt', 'c.txt'), putBack('a.txt')],
          sends: ['trash a', 'rename b to c.txt', 'restore a v1'],
        },
        {
          name: 'removes a file put back with no bytes once the trash was emptied',
          steps: [recycle('a', 'a.txt'), holdsEnd, emptyTrash, putBack('a.txt')],
          sends: ['trash a', 'restore a v1'],
          shows: {},
        },
      ])('$name', play)

      it('sends a folder put back after its delete was sent as a new folder, and takes its files out of the trash', async () => {
        await start([
          dir('dir:d', 'docs'),
          item('a', 'a.txt', { parentId: 'dir:d' }),
          item('b', 'b.txt', { parentId: 'dir:d' }),
        ])
        await read('b', 'docs/b.txt', 'old!')
        await run(recycle('dir:d', 'docs'))
        calls.length = 0

        await run(putBack('docs'))

        // The files in the folder are examined in the order the folder lists them.
        expect(told().sort()).toEqual([
          'create dir docs',
          // For b.txt, the one with its bytes.
          'mountChanged',
          'restore a v1',
          'restore b v1',
        ])
        expect(shown()).toEqual({
          docs: 'dir:docs\ndir:docs',
          'docs/a.txt': 'a\nv1',
          'docs/b.txt': 'b\nv1',
        })
        expect(readFileSync(abs('docs/b.txt'), 'utf8')).toBe('old!')
      })
    })

    it('does not copy a file whose bytes left the PC before its turn to be sent', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      calls.length = 0

      // The save waits its turn behind a page of changes, and the file is
      // dehydrated before it runs.
      const page = Promise.withResolvers<void>()
      const applied = folder.changes(async () => {
        await page.promise
        return changesOf([])
      })
      expect(await folder.answer('resend', ['a'])).toEqual({ a: 'asked' })
      windows.of(abs('a.txt'))!.hydrated = false
      page.resolve()
      await applied
      await settled()

      expect(called('write')).toEqual([])
    })

    it('removes a save the daemon has when the library drops the item before it uploads', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved over')
      await folder.examine('a.txt')
      calls.length = 0

      await folder.changes(changesOf([], ['a']))

      expect(called('create')).toEqual([])
      expect(existsSync(abs('a.txt'))).toBe(false)
    })

    it('reads a page of changes only once a save made before it has been answered', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved here')

      const saved = folder.examine('a.txt')
      // The library as the daemon has it when it is asked.
      await folder.changes(async () =>
        changesOf([
          item('a', 'a.txt', {
            contentVersion: called('write').length === 0 ? 'v1' : 'saved-1',
            uploaded: false,
          }),
        ]),
      )
      await saved

      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('saved here')
      expect(windows.of(abs('a.txt'))?.identity).toStartWith('a\nsaved-1')
    })

    it('goes on to the next change when one fails before it is sent', async () => {
      endsUnsettled('the save that could not be read is sent once the file next changes')
      await start([item('a', 'a.txt'), item('b', 'b.txt')])
      await read('a', 'a.txt', 'old!')
      await run(
        remove('a', 'a.txt'),
        put('a.txt', 'put in its place'),
        rename('b', 'b.txt', 'c.txt'),
      )
      const real = fs.statSync
      const stat = spyOn(fs, 'statSync').mockImplementation(((path: string, o?: unknown) => {
        if (path === abs('a.txt') && o === undefined) {
          throw Object.assign(new Error('Access is denied'), { code: 'EPERM' })
        }
        return (real as (p: string, o?: unknown) => unknown)(path, o)
      }) as typeof fs.statSync)

      try {
        await renamesSent()
      } finally {
        stat.mockRestore()
      }

      expect(called('rename')).toEqual([['b', null, 'c.txt']])
    })

    it('answers an expired page of changes without applying it', async () => {
      await start([item('a', 'a.txt')])

      const page = await folder.changes({ ...pageOf([], ['a']), expired: true })

      expect(page.expired).toBe(true)
      expect(readdirSync(root)).toEqual(['a.txt'])
    })

    it('walks the folder once for the scans asked for while one waits its turn', async () => {
      await start([item('a', 'a.txt')])
      const listed = spyOn(fs, 'readdirSync')

      try {
        await Promise.all([folder.scan(), folder.scan(), folder.scan()])
        expect(listed.mock.calls.filter(([path]) => path === root)).toHaveLength(1)
      } finally {
        listed.mockRestore()
      }
    })
    describe('the rows of what the folder and the library agreed on', () => {
      /** Each row, as `id parent/name version state`. */
      const kept = () =>
        agreed
          .all()
          .map((r) => `${r.id} ${r.parentId ?? ''}/${r.name} ${r.version} ${r.state}`)
          .sort()
      const pendingRow: Step = () =>
        agreed.write({
          ...{ id: 'z', parentId: null, name: 'z.txt', directory: false, version: 'v1' },
          ...{ ref: '', born: '', state: 'pending' },
        })

      it.each<{
        name: string
        items: ProviderItem[]
        steps: (Step | Step[])[]
        rows: string[]
        unsettled?: string
      }>([
        {
          name: 'keeps the row of a file deleted here as deleted once the daemon takes the delete',
          items: [item('b', 'b.txt')],
          steps: [remove('b', 'b.txt'), holdsEnd],
          rows: ['b /b.txt v1 deleted'],
        },
        {
          name: 'keeps the row as it was for a rename the daemon did not take',
          unsettled: 'the daemon refused the rename, which the next start sends',
          items: [item('a', 'a.txt')],
          steps: [() => fails.add('rename'), rename('a', 'a.txt', 'c.txt'), holdsEnd],
          rows: ['a /a.txt v1 placed'],
        },
        {
          name: 'keeps the rows of a folder deleted here and of what was in it as deleted once the daemon takes the delete',
          items: [
            dir('dir:d', 'docs'),
            item('a', 'a.txt', { parentId: 'dir:d' }),
            item('b', 'b.txt'),
          ],
          steps: [rm('docs'), examine('docs')],
          rows: ['a dir:d/a.txt v1 deleted', 'b /b.txt v1 placed', 'dir:d /docs  deleted'],
        },
        {
          name: 'drops the row of an item the library removed, and a pending row whose item is neither listed nor in the folder at the next rebuild',
          items: [item('a', 'a.txt'), item('b', 'b.txt')],
          steps: [page([], ['b']), pendingRow, rebuild],
          rows: ['a /a.txt v1 placed'],
        },
        {
          name: 'drops the rows written against another library once a reset replaced it',
          items: [item('a', 'a.txt')],
          steps: [
            pendingRow,
            () => {
              library = [item('b', 'b.txt')]
              listedFrom = 'reset-1'
            },
            rebuild,
          ],
          rows: ['b /b.txt v1 placed'],
        },
      ])('$name', async ({ items, steps, rows: expected, unsettled }) => {
        if (unsettled) endsUnsettled(unsettled)
        await start(items)
        await run(...steps)
        await settled()
        expect(kept()).toEqual(expected)
      })

      it('marks a new item pending until its placeholder is made', async () => {
        let during: string[] = []
        const create = windows.cloud.create
        spyOn(windows.cloud, 'create').mockImplementationOnce((...args) => {
          during = kept()
          return create(...args)
        })

        await start([item('a', 'a.txt')])

        expect(during).toEqual(['a /a.txt v1 pending'])
        expect(kept()).toEqual(['a /a.txt v1 placed'])
      })

      it.each<{ name: string; takesPlace: () => void; after: () => Promise<unknown> }>([
        {
          name: "keeps the reference number a row has where another item's placeholder is at the row's path as it is written",
          takesPlace: () => renameSync(abs('b.txt'), abs('c.txt')),
          after: () => event(Callback.renamed, 'b', 'c.txt'),
        },
        {
          name: "keeps the reference number a row has where a file made since is at the row's path as it is written",
          takesPlace: () => writeFileSync(abs('c.txt'), 'made here'),
          after: () => folder.examine('c.txt'),
        },
      ])('$name', async ({ takesPlace, after }) => {
        await start([item('a', 'a.txt'), item('b', 'b.txt')])
        const ref = agreed.get('a')?.ref
        // As the daemon takes the rename, the file is renamed on and another
        // takes its place, whose callbacks come after the row is written.
        whileRenaming = () => {
          whileRenaming = undefined
          renameSync(abs('c.txt'), abs('d.txt'))
          takesPlace()
        }
        renameSync(abs('a.txt'), abs('c.txt'))
        await event(Callback.renamed, 'a', 'c.txt')
        await renamesSent()

        expect(agreed.get('a')).toMatchObject({ name: 'c.txt', ref })
        await event(Callback.renamed, 'a', 'd.txt')
        await after()
        await renamesSent()
      })

      it("takes the new file's reference number for the row of a file saved by replacement as the daemon takes its rename", async () => {
        await start([item('a', 'a.txt')])
        await read('a', 'a.txt', 'old!')
        whileRenaming = () => {
          whileRenaming = undefined
          rmSync(abs('c.txt'))
          writeFileSync(abs('c.txt'), 'swapped in')
        }
        renameSync(abs('a.txt'), abs('c.txt'))
        await event(Callback.renamed, 'a', 'c.txt')
        await renamesSent()
        await event(Callback.deleted, 'a', 'c.txt', { identity: 'a\nv1' })
        await renamesSent()

        expect(agreed.get('a')).toMatchObject({
          name: 'c.txt',
          ref: String(statSync(abs('c.txt')).ino),
        })
        expect(stored.get('a')?.toString()).toBe('swapped in')
      })

      it('commits the rows a page of changes writes in one transaction', async () => {
        await start([item('a', 'a.txt'), item('b', 'b.txt')])
        const commits = spyOn(Database.prototype, 'transaction')

        await folder.changes(changesOf([item('a', 'c.txt'), item('b', 'd.txt')]))

        expect(commits).toHaveBeenCalledTimes(1)
        commits.mockRestore()
        expect(kept()).toEqual(['a /c.txt v1 placed', 'b /d.txt v1 placed'])
      })
    })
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
      const again = createFolder({ root, handoffDir, cloud: windows.cloud, daemon, agreed })

      expect(((await folder.answer('list', [])) as string[]).sort()).toEqual(['held', 'kept'])
      expect(((await again.answer('list', [])) as string[]).sort()).toEqual(['held', 'kept'])
      expect(await again.answer('dehydrate', ['held'])).toEqual({ held: 'done' })
      expect(windows.of(abs('held.txt'))?.hydrated).toBe(false)
    })

    it('leaves out of a list a file still holding the version another device replaced', async () => {
      endsUnsettled('the file waits for a program to close it before it takes the library version')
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

    it("hands a held file's bytes back as a save, and says so for a file it does not hold", async () => {
      expect(await folder.answer('resend', ['held', 'cloud'])).toEqual({
        held: 'asked',
        cloud: 'not-hydrated',
      })
      await folder.scan()

      expect(called('write')).toEqual([['held', expect.any(String), 'v1']])
      expect(stored.get('held')?.toString()).toBe('held')
    })
  })

  describe('removing the folder on sign-out', () => {
    beforeEach(() =>
      endsUnsettled('sign-out takes the folder down, and the rows go with the data folder'),
    )

    it('keeps the backup a swap save left inside its hold', async () => {
      await start([item('a', 'a.txt')], 200)
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'first save')
      await folder.examine('a.txt')
      renameSync(abs('a.txt'), abs('a.txt~'))
      await event(Callback.renamed, 'a', 'a.txt~')
      writeFileSync(abs('a.txt'), 'swapped in')
      await folder.examine('a.txt')
      folder.detach()

      expect(prune(windows.cloud, root)).toBe('unsent')
      expect(readFileSync(abs('a.txt~'), 'utf8')).toBe('first save')
    })

    it('deletes everything the library holds, and the folder with it, reporting each file and folder it looks at', async () => {
      await start([
        dir('dir:d', 'docs'),
        item('a', 'a.txt', { parentId: 'dir:d' }),
        item('b', 'b.txt'),
      ])
      await read('b', 'b.txt', 'old!')
      let reported = 0

      expect(prune(windows.cloud, root, root, null, [], () => reported++)).toBe('removed')
      expect(existsSync(root)).toBe(false)
      // The folder itself, docs, docs/a.txt and b.txt.
      expect(reported).toBe(4)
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
    /** When the changes made while the provider was not running were made. */
    const T = 1_800_000_000_000

    beforeEach(() => {
      records = []
    })

    it('finds its placeholders, and sends a save and a new file made while it was not running, each at its time', async () => {
      await start([item('a', 'a.txt'), item('b', 'b.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved while away')
      noted('a.txt', R.write, T)
      writeFileSync(abs('made.txt'), 'made while away')
      noted('made.txt', R.create | R.write, T + 1)
      const reads = spyOn(fs, 'createReadStream')

      await start([item('a', 'a.txt'), item('b', 'b.txt')])

      expect(readdirSync(root).sort()).toEqual(['a.txt', 'b.txt', 'made.txt'])
      expect(stored.get('a')?.toString()).toBe('saved while away')
      expect(stored.get('new-made.txt')?.toString()).toBe('made while away')
      // Each file's bytes are read from the folder once, by the copy the put sends.
      const fromFolder = reads.mock.calls.filter(([path]) => String(path).startsWith(root))
      reads.mockRestore()
      expect(fromFolder).toEqual([])
    })

    it("does not send a save over another device's newer version after starting again", async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved here')
      await folder.examine('a.txt')

      // The save has not uploaded, so Windows still has the file out of sync.
      await start([item('a', 'a.txt', { contentVersion: 'v9', size: 9 })])

      expect(stored.get('a')?.toString()).toBe('saved here')
      expect(windows.of(abs('a.txt'))).toMatchObject({ identity: 'a\nv9', hydrated: false })
    })

    it("has Windows fetch another device's later version where the daemon keeps a save made while it was not running as a past version", async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved while away')
      noted('a.txt', R.write, T)
      createdBehind = 'v2'

      restart()
      await folder.refresh()

      expect(told()).toContain(`create file a.txt at ${T}`)
      expect(stored.get('a')?.toString()).toBe('saved while away')
      expect(windows.of(abs('a.txt'))).toMatchObject({ identity: 'a\nv2', hydrated: false })
    })

    it('sends a save made during the start with no time, not with the time of the earlier save made while closed', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved while closed')
      noted('a.txt', R.write, T)
      createdBehind = 'v2'

      restart()
      const root = agreed.rootRef.bind(agreed)
      spyOn(agreed, 'rootRef').mockImplementationOnce(() => {
        // The comparison has read the journal, and the bytes are not sent yet.
        write('a.txt', 'saved during the start')
        noted('a.txt', R.write, Date.now())
        return root()
      })
      await folder.refresh()

      expect(told()).toContain('create file a.txt')
      expect(told()).not.toContain(`create file a.txt at ${T}`)
      endsUnsettled('the daemon stand-in takes bytes sent with no time as a new file')
    })

    it('does not send a file waiting to upload again each time it starts', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved here')
      await folder.examine('a.txt')
      stored.clear()

      await start([item('a', 'a.txt', { contentVersion: 'saved-1', uploaded: false })])

      expect(stored.has('a')).toBe(false)
    })

    it.each<{ name: string; before: ProviderItem[]; between?: () => void; after: ProviderItem[] }>([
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

    it('sends a rename made while it was not running at its time', async () => {
      await start([item('a', 'a.txt')])
      renameSync(abs('a.txt'), abs('renamed-here.txt'))
      noted('renamed-here.txt', R.newName, T)

      restart()
      await folder.refresh()

      expect(told()).toContain(`a to renamed-here.txt at ${T}`)
      expect(shown()).toEqual({ 'renamed-here.txt': 'a\nv1' })
    })

    it('takes a file put back from the Recycle Bin after its delete was sent out of the trash, by its reference number', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      renameSync(abs('a.txt'), join(base, 'recycled'))
      windows.strip(join(base, 'recycled'))
      await event(Callback.deleted, 'a', 'a.txt', { identity: 'a\nv1' })
      await renamesSent()
      expect(agreed.get('a')?.state).toBe('deleted')

      renameSync(join(base, 'recycled'), abs('a.txt'))
      await folder.examine('a.txt')

      expect(called('restore')).toEqual([['a', 'v1']])
      expect(windows.of(abs('a.txt'))?.identity).toStartWith('a\n')
    })

    it('takes a file deleted while it ran and put back while it was not running out of the trash, at the time it was put back', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      renameSync(abs('a.txt'), join(base, 'recycled'))
      noted('../recycled', R.newName, T)
      windows.strip(join(base, 'recycled'))
      await event(Callback.deleted, 'a', 'a.txt', { identity: 'a\nv1' })
      await renamesSent()
      library = []
      renameSync(join(base, 'recycled'), abs('a.txt'))
      noted('a.txt', R.newName, T + 10)

      restart()
      await folder.refresh()

      expect(told()).toContain(`a to a.txt at ${T + 10}`)
      expect(shown()).toEqual({ 'a.txt': expect.stringMatching(/^a\n/) })
    })

    it('brings back the file the library has at its old name and sends the renamed file as new, where a file put back from the Recycle Bin while closed is renamed as the start reads the library', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      renameSync(abs('a.txt'), join(base, 'recycled'))
      windows.strip(join(base, 'recycled'))
      await event(Callback.deleted, 'a', 'a.txt', { identity: 'a\nv1' })
      await renamesSent()
      library = []
      renameSync(join(base, 'recycled'), abs('a.txt'))
      noted('a.txt', R.newName, T)
      whileListing = () => {
        if (!existsSync(abs('a.txt')) || windows.of(abs('a.txt'))) return
        renameSync(abs('a.txt'), abs('b.txt'))
        noted('b.txt', R.newName, T + 1)
      }

      restart()
      await folder.refresh()
      await settled()

      expect(shown()).toEqual({ 'a.txt': 'a\nv1', 'b.txt': expect.stringMatching(/^new-b\.txt\n/) })
      expect(stored.get('new-b.txt')?.toString()).toBe('old!')
    })

    it('sends the delete of a file put back from the Recycle Bin and deleted again while it was not running, where it stopped after the daemon restored the file to a folder made again and before the rename', async () => {
      await start([
        dir('dir:d', 'docs'),
        item('a', 'a.txt', { parentId: 'dir:d' }),
        item('c', 'c.txt'),
      ])
      await folder.checkpoint(position())
      await read('a', 'docs/a.txt', 'old!')
      renameSync(abs('docs/a.txt'), join(base, 'recycled'))
      noted('../recycled', R.newName, T)
      windows.strip(join(base, 'recycled'))
      await event(Callback.deleted, 'a', 'docs/a.txt', { identity: 'a\nv1' })
      rmSync(abs('docs'), { recursive: true })
      await event(Callback.deleted, 'dir:d', 'docs', { identity: 'dir:d\ndir:d' })
      await renamesSent()
      library = library.filter((i) => i.id === 'c')
      renameSync(join(base, 'recycled'), abs('b.txt'))
      noted('b.txt', R.newName, T + 10)
      // Restored to docs, made again, and stopped before the rename.
      fails.add('rename')
      await folder.examine('b.txt').catch(() => {})
      fails.delete('rename')
      expect(called('restore')).toHaveLength(1)
      noted('b.txt', R.delete, T + 20)
      rmSync(abs('b.txt'))
      calls.length = 0

      restart()
      await folder.refresh()

      expect(told()).toContain(`a deleted at ${T + 20}`)
      expect(Object.keys(shown())).toEqual(['c.txt'])
    })

    it('takes a file put back unchanged while it was not running out of the trash as the item, not as a new file', async () => {
      const version = versionOf('old!')
      await start([item('a', 'a.txt', { contentVersion: version })])
      await read('a', 'a.txt', 'old!')
      renameSync(abs('a.txt'), join(base, 'recycled'))
      noted('../recycled', R.newName, T)
      windows.strip(join(base, 'recycled'))
      await event(Callback.deleted, 'a', 'a.txt', { identity: `a\n${version}` })
      await renamesSent()
      library = []
      renameSync(join(base, 'recycled'), abs('a.txt'))
      noted('a.txt', R.newName, T + 10)

      restart()
      await folder.refresh()
      await settled()

      expect(told()).toContain(`a to a.txt at ${T + 10}`)
      expect(called('create')).toEqual([])
      expect(shown()).toEqual({ 'a.txt': expect.stringMatching(/^a\n/) })
    })

    it('keeps a file sent to the Recycle Bin and put back unchanged, both while it was not running', async () => {
      const version = versionOf('old!')
      await start([item('a', 'a.txt', { contentVersion: version })])
      await read('a', 'a.txt', 'old!')
      await folder.checkpoint(position())
      await folder.checkpoint(position())
      folder.detach()
      renameSync(abs('a.txt'), join(base, 'recycled'))
      noted('../recycled', R.newName, T)
      windows.strip(join(base, 'recycled'))
      renameSync(join(base, 'recycled'), abs('a.txt'))
      noted('a.txt', R.newName, T + 10)
      calls.length = 0

      restart()
      await folder.refresh()
      await settled()

      expect(called('trash')).toEqual([])
      expect(told().filter((line) => line.includes('deleted'))).toEqual([])
      expect(shown()).toEqual({ 'a.txt': expect.stringMatching(/^a\n/) })
    })

    it("applies the library's list where Windows refuses to make a file put back while it was not running a placeholder again", async () => {
      const version = versionOf('old!')
      await start([item('a', 'a.txt', { contentVersion: version })])
      await read('a', 'a.txt', 'old!')
      await folder.checkpoint(position())
      folder.detach()
      renameSync(abs('a.txt'), join(base, 'recycled'))
      noted('../recycled', R.newName, T)
      windows.strip(join(base, 'recycled'))
      renameSync(join(base, 'recycled'), abs('a.txt'))
      noted('a.txt', R.newName, T + 10)
      library = [item('a', 'a.txt', { contentVersion: version }), item('b', 'b.txt')]
      const convert = spyOn(windows.cloud, 'convert').mockImplementation(() => {
        throw new Error('The cloud operation was not completed')
      })

      try {
        restart()
        await folder.refresh()
      } finally {
        convert.mockRestore()
      }

      expect(Object.keys(shown())).toContain('b.txt')
    })

    it('sends no delete for what is in a folder it cannot read, and keeps its rows', async () => {
      await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })])
      fs.chmodSync(abs('docs'), 0o000)
      try {
        restart()
        await folder.refresh()
      } finally {
        fs.chmodSync(abs('docs'), 0o755)
      }

      expect(called('applyBatch')).toEqual([])
      expect(agreed.get('a')?.state).toBe('placed')
    })

    it('takes a folder deleted while it ran and put back while it was not running out of the trash, with its file as the same file', async () => {
      await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })])
      await read('a', 'docs/a.txt', 'old!')
      renameSync(abs('docs'), join(base, 'recycled'))
      noted('../recycled', R.newName, T)
      windows.strip(join(base, 'recycled'))
      await event(Callback.deleted, 'dir:d', 'docs', { identity: 'dir:d\ndir:d' })
      await renamesSent()
      library = []
      renameSync(join(base, 'recycled'), abs('docs'))
      noted('docs', R.newName, T + 10)

      restart()
      await folder.refresh()

      expect(told()).toContain(`a to docs/a.txt at ${T + 10}`)
      // Only the put of the missed-changes pass, which names the version it holds,
      // whose bytes have no write since and take the time the start began.
      expect(told().filter((call) => call.startsWith('create file'))).toEqual([
        'create file dir:docs/a.txt at start',
      ])
      expect(called('create').find(([, , kind]) => kind === 'file')?.[4]).toEqual({
        at: expect.any(Number),
        base: 'v1',
      })
      expect(shown()).toMatchObject({ 'docs/a.txt': expect.stringMatching(/^a\n/) })
    })

    it("leaves the held deletes of files in a folder that is gone to the rebuild, which sends them with the folder's delete", async () => {
      await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })])
      noted('docs/a.txt', R.delete, T)
      noted('docs', R.delete, T)
      rmSync(abs('docs'), { recursive: true })
      await event(Callback.deleted, 'a', join('docs', 'a.txt'))

      await folder.refresh()

      expect(called('trash')).toEqual([])
      expect(told()).toContain(`a deleted at ${T}, docs deleted at ${T}`)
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

    it('takes a backup left from a save by replacement before a restart as the file renamed, by its reference number, and the new file as new', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      // The program renamed the original to its backup and put the new file
      // in its place while the provider was not running.
      renameSync(abs('a.txt'), abs('a.bak'))
      noted('a.bak', R.newName, T)
      writeFileSync(abs('a.txt'), 'swapped in')
      noted('a.txt', R.create | R.write, T + 1)

      library = [item('a', 'a.txt')]
      restart()
      await folder.refresh()
      await settled()

      expect(told()).toContain(`a to a.bak at ${T}`)
      expect(called('create')).toEqual([
        [null, 'a.txt', 'file', expect.any(String), { at: T + 1, base: null }],
      ])
      expect(shown()).toMatchObject({ 'a.bak': 'a\nv1' })
    })
    it('takes the new file as the save, and the backup as a new file, where it stopped after marking the backup of a save by replacement', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      // A save that has not uploaded, so the backup is the only copy of it.
      write('a.txt', 'first save')
      await folder.examine('a.txt')
      calls.length = 0
      folder.detach()
      // What a stop between marking the backup and sending the new file
      // leaves: the row still has the backup's reference number.
      renameSync(abs('a.txt'), abs('a.bak'))
      noted('a.bak', R.newName, T)
      windows.cloud.update(abs('a.bak'), {
        identity: '\nsaved-1',
        size: 0,
        createdAt: 0,
        modifiedAt: 0,
        directory: false,
        inSync: false,
      })
      writeFileSync(abs('a.txt'), 'swapped in')
      noted('a.txt', R.create | R.write, T + 1)

      restart()
      await folder.refresh()
      await settled()

      expect(told().filter((line) => !line.startsWith('list'))).toEqual([
        `create file a.txt at ${T + 1}`,
        'create file a.bak',
      ])
      expect(shown()).toMatchObject({
        'a.txt': expect.stringMatching(/^a\n/),
        'a.bak': expect.stringMatching(/^new-a.bak\n/),
      })
      expect(readFileSync(abs('a.bak'), 'utf8')).toBe('first save')
    })

    it('sends each file of a folder made while it was not running once, at its own time', async () => {
      await start([item('a', 'a.txt')])
      mkdirSync(abs('n'))
      noted('n', R.create, T)
      for (const [i, name] of ['n/x.txt', 'n/y.txt', 'z.txt'].entries()) {
        writeFileSync(abs(name), name)
        noted(name, R.create | R.write, T + 1 + i)
      }

      restart()
      await folder.refresh()
      await settled()

      expect(told().filter((line) => line.startsWith('create'))).toEqual([
        'create dir n',
        `create file dir:n/x.txt at ${T + 1}`,
        `create file dir:n/y.txt at ${T + 2}`,
        `create file z.txt at ${T + 3}`,
      ])
      expect(shown()).toMatchObject({
        n: 'dir:n\ndir:n',
        'n/x.txt': expect.stringMatching(/^new-x.txt\n/),
      })
    })

    it.each<{
      name: string
      items: ProviderItem[]
      refused: string
      change: () => Promise<void>
      sends: string
    }>([
      {
        name: 'a file rename',
        items: [item('a', 'a.txt')],
        refused: 'rename',
        change: async () => {
          renameSync(abs('a.txt'), abs('c.txt'))
          noted('c.txt', R.newName, T)
          await event(Callback.renamed, 'a', 'c.txt')
          await renamesSent()
        },
        sends: `a to c.txt at ${T}`,
      },
      {
        name: 'a folder rename',
        items: [dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })],
        refused: 'rename',
        change: async () => {
          renameSync(abs('docs'), abs('papers'))
          noted('papers', R.newName, T)
          await event(Callback.renamed, 'dir:d', 'papers').catch(() => {})
        },
        sends: `docs to papers at ${T}`,
      },
      {
        name: 'a folder delete',
        items: [dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })],
        refused: 'trash',
        change: async () => {
          noted('docs/a.txt', R.delete, T)
          noted('docs', R.delete, T)
          rmSync(abs('docs'), { recursive: true })
          await event(Callback.deleted, 'dir:d', 'docs', { identity: 'dir:d\ndir:d' }).catch(
            () => {},
          )
        },
        sends: `docs deleted at ${T}`,
      },
    ])('sends $name the daemon refused at the next start, past a checkpoint', async (c) => {
      await start(c.items)
      fails.add(c.refused)
      await c.change()
      fails.delete(c.refused)

      await folder.checkpoint(position())
      restart()
      await folder.refresh()

      expect(told().join('\n')).toContain(c.sends)
    })

    it('sends a delete made in a folder it could not read once it can, past a checkpoint', async () => {
      await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })])
      noted('docs/a.txt', R.delete, T)
      rmSync(abs('docs/a.txt'))
      fs.chmodSync(abs('docs'), 0o000)
      try {
        restart()
        await folder.refresh()
        await folder.checkpoint(position())
      } finally {
        fs.chmodSync(abs('docs'), 0o755)
      }

      restart()
      await folder.refresh()

      expect(told()).toContain(`a deleted at ${T}`)
    })

    it('saves the journal position past a folder it could not read at two starts in a row, and sends a delete made in it once it can', async () => {
      await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })])
      await folder.checkpoint(position())
      const saved = agreed.position()
      noted('docs/a.txt', R.delete, T)
      rmSync(abs('docs/a.txt'))
      fs.chmodSync(abs('docs'), 0o000)
      try {
        restart()
        await folder.refresh()
        await folder.checkpoint(position())
        expect(agreed.position()).toEqual(saved)
        restart()
        await folder.refresh()
        await folder.checkpoint(position())
        expect(agreed.position()).toEqual(position())
      } finally {
        fs.chmodSync(abs('docs'), 0o755)
      }
      expect(called('applyBatch')).toEqual([])

      restart()
      await folder.refresh()

      expect(told().join('\n')).toContain('a deleted at')
    })

    it('trashes a file sent to the Recycle Bin while closed at the time it left, where it is put back after the start read the folder', async () => {
      await start([item('a', 'a.txt')])
      await folder.checkpoint(position())
      await read('a', 'a.txt', 'old!')
      renameSync(abs('a.txt'), join(base, 'recycled'))
      noted('../recycled', R.newName, T)
      whileListing = () => {
        whileListing = undefined
        renameSync(join(base, 'recycled'), abs('a.txt'))
        noted('a.txt', R.newName, T + 10)
      }
      calls.length = 0

      restart()
      await folder.refresh()

      expect(told()).toContain(`a deleted at ${T}`)
    })

    it('keeps a file saved by replacement while it ran, keeping a backup it deleted later, and sends no delete for it at the next start', async () => {
      await start([item('a', 'a.txt')])
      await folder.checkpoint(position())
      await read('a', 'a.txt', 'old!')
      renameSync(abs('a.txt'), abs('a.bak'))
      noted('a.bak', R.newName, T - 100)
      await event(Callback.renamed, 'a', 'a.bak')
      writeFileSync(abs('a.txt'), 'swapped in')
      noted('a.txt', R.create | R.write, T - 99)
      await folder.examine('a.txt')
      await renamesSent()
      // The backup is sent as a new file once the hold has passed again.
      await Bun.sleep(30)
      await settled()
      noted('a.bak', R.delete, T)
      const backup = windows.of(abs('a.bak'))?.identity ?? ''
      rmSync(abs('a.bak'))
      await event(Callback.deleted, backup.split('\n')[0], 'a.bak', { identity: backup })
      await renamesSent()
      calls.length = 0

      restart()
      await folder.refresh()
      await settled()

      expect(told().join('\n')).not.toContain('a deleted')
      expect(readFileSync(abs('a.txt'), 'utf8')).toBe('swapped in')
    })

    it('sends a rename and a file made at the old name as they are, where it stopped as the daemon took an earlier rename of the file', async () => {
      await start([item('a', 'a.txt')])
      await folder.checkpoint(position())
      // As the daemon takes the rename, the file is renamed on and a file is
      // made at its name, and the provider stops before their callbacks.
      whileRenaming = () => {
        whileRenaming = undefined
        renameSync(abs('c.txt'), abs('d.txt'))
        noted('d.txt', R.newName, T)
        writeFileSync(abs('c.txt'), 'made here')
        noted('c.txt', R.create | R.write, T + 1)
      }
      renameSync(abs('a.txt'), abs('c.txt'))
      noted('c.txt', R.newName, T - 1)
      await event(Callback.renamed, 'a', 'c.txt')
      await renamesSent()
      calls.length = 0

      restart()
      await folder.refresh()
      await settled()

      expect(told()).toContain(`a to d.txt at ${T}`)
      expect(told()).toContain(`create file c.txt at ${T + 1}`)
      expect(stored.get('a')).toBeUndefined()
    })

    it('sends a rename made while it was not running of a file saved by replacement while it ran', async () => {
      await start([item('a', 'a.txt')])
      await folder.checkpoint(position())
      await read('a', 'a.txt', 'old!')
      noted('a.txt', R.delete, T - 100)
      rmSync(abs('a.txt'))
      await event(Callback.deleted, 'a', 'a.txt')
      writeFileSync(abs('a.txt'), 'swapped in')
      noted('a.txt', R.create | R.write, T - 99)
      await folder.examine('a.txt')
      await renamesSent()
      renameSync(abs('a.txt'), abs('b.txt'))
      noted('b.txt', R.newName, T)
      calls.length = 0

      restart()
      await folder.refresh()
      await settled()

      expect(told()).toContain(`a to b.txt at ${T}`)
      expect(Object.keys(shown())).toEqual(['b.txt'])
    })

    it('sends a rename made while a start read the library, where the provider stopped before its callback', async () => {
      await start([item('a', 'a.txt')])
      await folder.checkpoint(position())
      let once = true
      whileListing = () => {
        if (!once) return
        once = false
        renameSync(abs('a.txt'), abs('c.txt'))
        noted('c.txt', R.newName, T)
      }
      restart()
      await folder.refresh()
      whileListing = undefined
      calls.length = 0

      restart()
      await folder.refresh()
      await settled()

      expect(told()).toContain(`a to c.txt at ${T}`)
      expect(Object.keys(shown())).toEqual(['c.txt'])
    })

    it('sends a rename made while a start read the library at the next start, where the daemon refused it', async () => {
      await start([item('a', 'a.txt')])
      await folder.checkpoint(position())
      let once = true
      let renamed: Promise<void> | undefined
      whileListing = () => {
        if (!once) return
        once = false
        renameSync(abs('a.txt'), abs('c.txt'))
        noted('c.txt', R.newName, T)
        renamed = event(Callback.renamed, 'a', 'c.txt')
      }
      restart()
      fails.add('rename')
      await folder.refresh()
      whileListing = undefined
      await renamed?.catch(() => {})
      await renamesSent()
      fails.delete('rename')
      calls.length = 0

      restart()
      await folder.refresh()
      await settled()

      expect(told()).toContain(`a to c.txt at ${T}`)
    })

    it('puts the other files and ends the start where the daemon refuses one, and keeps the journal position for the next start', async () => {
      await start([item('a', 'a.txt')])
      await folder.checkpoint(position())
      const saved = agreed.position()
      writeFileSync(abs('bad.txt'), 'x')
      noted('bad.txt', R.create | R.write, T)
      writeFileSync(abs('good.txt'), 'y')
      noted('good.txt', R.create | R.write, T + 1)
      // Refused as the pass puts it, and the scan that ends the start leaves it.
      whileCreating = () => {
        if (calls.at(-1)?.[2] === 'bad.txt') throw new Error('refused')
      }
      library = [item('a', 'a.txt'), item('b', 'b.txt')]
      restart()

      await folder.refresh()

      expect(told()).toContain(`create file good.txt at ${T + 1}`)
      expect(Object.keys(shown())).toContain('b.txt')
      expect(agreed.position()).toEqual(saved)
      expect(agreed.savedPut()).toBeNull()
      endsUnsettled('the file the daemon refused waits for the next start')
    })

    it('keeps an empty folder moved out and back in while it was not running, after its delete was sent, as a new folder', async () => {
      await start([dir('dir:d', 'docs')])
      const ref = String(statSync(abs('docs')).ino)
      const away = join(realpathSync.native(base), 'away')
      renameSync(abs('docs'), away)
      await event(Callback.renamed, 'dir:d', 'docs', { identity: 'dir:d\ndir:d', path: away })
      library = []
      await folder.checkpoint(position())
      // As it comes back from outside the folder, with no placeholder.
      windows.strip(away)
      renameSync(away, abs('docs'))
      records?.push({ ref, parent: String(statSync(root).ino), time: T, reasons: R.newName })
      calls.length = 0

      restart()
      await folder.refresh()
      await settled()

      expect(Object.keys(shown())).toEqual(['docs'])
      expect(called('create')).toContainEqual([null, 'docs', 'dir'])
    })

    it('sends nothing done while a start whose batch the daemon refused waits to be tried again, and the next start sends it with its time', async () => {
      await start([item('a', 'a.txt')])
      await folder.checkpoint(position())
      renameSync(abs('a.txt'), abs('b.txt'))
      noted('b.txt', R.newName, T)
      fails.add('applyBatch')
      restart()
      await expect(folder.refresh()).rejects.toThrow('applyBatch failed')
      fails.delete('applyBatch')
      renameSync(abs('b.txt'), abs('c.txt'))
      noted('c.txt', R.newName, T + 1)
      await event(Callback.renamed, 'a', 'c.txt')
      await renamesSent()

      expect(called('rename')).toEqual([])
      calls.length = 0
      await folder.refresh()

      expect(told()).toContain(`a to c.txt at ${T + 1}`)
    })

    it('sends nothing for a folder renamed while a start whose batch the daemon refused waits to be tried again, and the next start sends it with its time', async () => {
      await start([dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })])
      renameSync(abs('docs/a.txt'), abs('docs/b.txt'))
      noted('docs/b.txt', R.newName, T)
      fails.add('applyBatch')
      restart()
      await expect(folder.refresh()).rejects.toThrow('applyBatch failed')
      fails.delete('applyBatch')
      renameSync(abs('docs'), abs('papers'))
      noted('papers', R.newName, T + 1)
      await event(Callback.renamed, 'dir:d', 'papers')
      await settled()

      expect(called('rename')).toEqual([])
      calls.length = 0
      await folder.refresh()

      expect(told().join(', ')).toContain(`docs to papers at ${T + 1}`)
    })

    it('makes a folder a start made and stopped before it finished again at its old place, empty, where it was moved while the app was closed, and leaves the files where they were moved', async () => {
      await start([item('a', 'a.txt')])
      mkdirSync(abs('docs'))
      noted('docs', R.create, T)
      writeFileSync(abs('docs/n.txt'), 'made while closed')
      noted('docs/n.txt', R.create | R.write, T + 1)
      // The start stops once it has put the file, before the rebuild that
      // places the folder its put made.
      let lists = 0
      whileListing = () => {
        if (++lists === 2) throw new Error('stopped')
      }
      restart()
      await expect(folder.refresh()).rejects.toThrow('stopped')
      whileListing = undefined
      expect(agreed.get('dir:docs')?.state).toBe('pending')
      renameSync(abs('docs'), abs('moved'))
      noted('moved', R.newName, T + 2)

      restart()
      await folder.refresh()
      await settled()

      expect(readdirSync(abs('docs'))).toEqual([])
      expect(readdirSync(abs('moved'))).toEqual(['n.txt'])
      expect(readFileSync(abs('moved/n.txt'), 'utf8')).toBe('made while closed')
    })

    it('sends a change the journal gives no time as made when the start began, before it read the folder', async () => {
      records = null
      await start([item('a', 'a.txt')])
      renameSync(abs('a.txt'), abs('b.txt'))
      let readAt = 0
      whileListing = () => {
        if (readAt) return
        readAt = Date.now()
        // Any change made from here on is later than the batch's.
        Bun.sleepSync(2)
      }
      restart()
      await folder.refresh()

      const [[batch]] = called('applyBatch') as [ProviderBatch][]
      expect(batch.files).toEqual([{ id: 'a', to: 'b.txt', at: expect.any(Number) }])
      expect(batch.files[0].at).toBeLessThanOrEqual(readAt)
    })

    it('sends a backup kept from a save by replacement as a new file at the next start, where the daemon refused it and the file it backs up was deleted since', async () => {
      await start([item('a', 'a.txt'), item('b', 'b.txt')])
      await folder.checkpoint(position())
      await read('a', 'a.txt', 'old!')
      renameSync(abs('a.txt'), abs('a.bak'))
      noted('a.bak', R.newName, T - 100)
      await event(Callback.renamed, 'a', 'a.bak')
      writeFileSync(abs('a.txt'), 'swapped in')
      noted('a.txt', R.create | R.write, T - 99)
      // Refused as the backup is sent once the hold has passed again.
      fails.add('create')
      await folder.examine('a.txt')
      await renamesSent()
      await Bun.sleep(30)
      await settled()
      fails.delete('create')
      noted('a.txt', R.delete, T)
      rmSync(abs('a.txt'))
      await event(Callback.deleted, 'a', 'a.txt')
      await renamesSent()
      library = library.filter((i) => i.id !== 'a')
      calls.length = 0

      restart()
      await folder.refresh()
      await settled()

      expect(told()).toContain(`create file a.bak at ${T - 100}`)
      expect(readFileSync(abs('a.bak'), 'utf8')).toBe('old!')
    })

    it('brings back the version the library has at the old name and sends the renamed file as new, where a file saved by replacement while closed is renamed as the start reads the library', async () => {
      await start([item('a', 'a.txt')])
      await folder.checkpoint(position())
      await read('a', 'a.txt', 'old!')
      rmSync(abs('a.txt'))
      writeFileSync(abs('a.txt'), 'saved')
      noted('a.txt', R.create | R.write, T)
      whileListing = () => {
        if (!existsSync(abs('a.txt')) || windows.of(abs('a.txt'))) return
        renameSync(abs('a.txt'), abs('b.txt'))
        noted('b.txt', R.newName, T + 1)
      }
      restart()
      await folder.refresh()
      await settled()

      expect(shown()).toEqual({ 'a.txt': 'a\nv1', 'b.txt': expect.stringMatching(/^new-b\.txt\n/) })
      expect(stored.get('new-b.txt')?.toString()).toBe('saved')
    })

    it('brings back the version the library has at the old name and sends the renamed file as new, where a file saved by replacement while closed whose put failed at the start is renamed while the app runs, before the next start', async () => {
      await start([item('a', 'a.txt')])
      await folder.checkpoint(position())
      await read('a', 'a.txt', 'old!')
      rmSync(abs('a.txt'))
      writeFileSync(abs('a.txt'), 'saved')
      noted('a.txt', R.create | R.write, T)
      fails.add('create')
      restart()
      await folder.refresh()
      await settled()
      fails.delete('create')

      renameSync(abs('a.txt'), abs('b.txt'))
      noted('b.txt', R.newName, T + 1)
      await folder.examine('a.txt')
      await folder.examine('b.txt')
      restart()
      await folder.refresh()
      await settled()

      expect(shown()).toEqual({ 'a.txt': 'a\nv1', 'b.txt': expect.stringMatching(/^new-b\.txt\n/) })
      expect(stored.get('new-b.txt')?.toString()).toBe('saved')
    })

    it('puts a file saved while it was not running in a folder another device trashed meanwhile, by the path of its folder', async () => {
      await start([
        dir('dir:d', 'docs'),
        item('a', 'a.txt', { parentId: 'dir:d' }),
        item('b', 'b.txt'),
      ])
      await folder.checkpoint(position())
      await read('a', 'docs/a.txt', 'old!')
      write('docs/a.txt', 'edited while closed')
      noted('docs/a.txt', R.write, T)
      // The library refuses a file put into a folder id it no longer has, as core does.
      whileCreating = () => {
        const [, parent, , kind] = calls.at(-1) as [string, string | null, string, string]
        if (kind === 'file' && parent && !library.some((i) => i.id === parent)) {
          throw new Error('No directory with that id')
        }
      }
      library = [item('b', 'b.txt'), item('c', 'c.txt')]
      restart()

      await folder.refresh()
      await settled()

      expect(told()).toContain(`create file dir:docs/a.txt at ${T}`)
      expect(Object.keys(shown())).toContain('c.txt')
      expect(readFileSync(abs('docs/a.txt'), 'utf8')).toBe('edited while closed')
    })

    it('keeps a library file named like a temporary file through a start with no journal, and sends no delete for it', async () => {
      records = null
      await start([item('t', 'notes.tmp'), item('b', 'b.txt')])

      restart()
      await folder.refresh()

      expect(told().join(', ')).not.toContain('t deleted')
      expect(called('restore')).toEqual([])
      expect(Object.keys(shown())).toEqual(['b.txt', 'notes.tmp'])
    })

    it('keeps a library file named like a temporary file through a start whose journal lists it', async () => {
      await start([item('t', '~$Budget.xlsx'), item('b', 'b.txt')])
      await read('t', '~$Budget.xlsx', 'data')
      noted('~$Budget.xlsx', R.write, T)

      restart()
      await folder.refresh()

      expect(told().join(', ')).not.toContain('t deleted')
      expect(called('restore')).toEqual([])
    })

    it('keeps a library file named like a temporary file through a start with no journal, against a real core library', async () => {
      records = null
      mkdirSync(join(base, 'core'))
      const lib = await coreLibrary(join(base, 'core'))
      const hash = versionOf('data')
      const file = { id: 't', name: 'notes.tmp', directory: '', hash, updatedAt: T, createdAt: T }
      await receive(lib, [file])
      const provider = lib.app.provider as unknown as Record<string, (...a: unknown[]) => unknown>
      const core = async <T>(method: string, ...args: unknown[]) => {
        calls.push([method, ...args])
        return (await provider[method]?.(...args)) as T
      }
      const over = () => {
        agreed?.close()
        agreed = openAgreedState(join(base, 'data', 'agreed.db'))
        folder = createFolder({ root, handoffDir, cloud: windows.cloud, daemon: core, agreed })
      }
      over()
      await folder.refresh()
      calls.length = 0

      over()
      await folder.refresh()

      expect(called('applyBatch')).toEqual([])
      expect(called('restore')).toEqual([])
      expect(Object.keys(shown())).toEqual(['notes.tmp'])
      // The library the row check after this test reads.
      library = await listItems(lib)
    })

    it.each([
      ['', false],
      [
        ', through a start where a program holds the file open as its placeholder is given the new id',
        true,
      ],
    ])(
      "keeps both names in the library where a folder is renamed here only by letter case while the app is closed and another device later saves a file in it under the old name, and shows this PC's name with this PC's file%s",
      async (_, held) => {
        records = []
        mkdirSync(join(base, 'core'))
        const lib = await coreLibrary(join(base, 'core'))
        const mine = versionOf('mine')
        await receive(lib, [
          { id: 'a', name: 'n3.txt', directory: 'G2', hash: mine, updatedAt: T, createdAt: T },
        ])
        const provider = lib.app.provider as unknown as Record<string, (...a: unknown[]) => unknown>
        const core = async <T>(method: string, ...args: unknown[]) => {
          calls.push([method, ...args])
          return (await provider[method]?.(...args)) as T
        }
        const over = () => {
          agreed?.close()
          agreed = openAgreedState(join(base, 'data', 'agreed.db'))
          folder = createFolder({
            root,
            handoffDir,
            cloud: windows.cloud,
            daemon: core,
            agreed,
            journal: journalOver(records ?? []),
          })
        }
        over()
        await folder.refresh()
        renameSync(abs('G2'), abs('g2'))
        noted('g2', R.newName, T + 1_000)
        await receive(lib, [
          {
            id: 'b',
            name: 'n3.txt',
            directory: 'G2',
            hash: versionOf('theirs'),
            updatedAt: T + 2_000,
            createdAt: T,
          },
        ])

        over()
        // Windows refuses to change the id of a placeholder a program holds open.
        const update = windows.cloud.update
        const idOf = (identity: string) => identity.split('\n')[0]
        const refused = spyOn(windows.cloud, 'update').mockImplementation(
          (path, placeholder, ...rest) => {
            const now = windows.cloud.placeholder(path)
            if (held && now && idOf(now.identity) !== idOf(placeholder.identity)) return false
            return update(path, placeholder, ...rest)
          },
        )
        await folder.refresh()
        refused.mockRestore()
        if (held) {
          over()
          await folder.refresh()
        }

        library = await listItems(lib)
        const pathOf = (i: ProviderItem): string => {
          const up = library.find((d) => d.id === i.parentId)
          return up ? `${pathOf(up)}/${i.name}` : i.name
        }
        const at = (path: string) => library.find((i) => pathOf(i) === path)
        expect(library.map(pathOf).sort()).toEqual(['G2', 'G2/n3.txt', 'g2', 'g2/n3.txt'])
        expect(at('G2/n3.txt')?.contentVersion).toBe(versionOf('theirs'))
        expect(at('g2/n3.txt')?.contentVersion).toBe(mine)
        expect(shown()).toEqual({
          g2: `${at('g2')?.id}\n${at('g2')?.contentVersion}`,
          'g2/n3.txt': `${at('g2/n3.txt')?.id}\n${mine}`,
        })
      },
    )

    it('leaves a save whose put fails at a start to the next start, which sends it with its time, and keeps the journal position until then', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved while closed')
      noted('a.txt', R.write, T)
      const saved = agreed.position()
      fails.add('create')

      restart()
      await folder.refresh()
      await settled()
      // A program reading the file after the scan, which leads back to it.
      await folder.examine('a.txt')

      expect(called('write')).toEqual([])
      expect(agreed.position()).toEqual(saved)
      fails.delete('create')
      calls.length = 0
      restart()
      await folder.refresh()

      expect(told()).toContain(`create file a.txt at ${T}`)
      expect(stored.get('a')?.toString()).toBe('saved while closed')
    })

    it('saves the journal position past a save whose put failed at two starts in a row, and sends it at the start after', async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved while closed')
      noted('a.txt', R.write, T)
      const saved = agreed.position()
      fails.add('create')

      restart()
      await folder.refresh()
      await settled()
      expect(agreed.position()).toEqual(saved)
      restart()
      await folder.refresh()
      await settled()
      expect(agreed.position()).toEqual(position())
      fails.delete('create')
      calls.length = 0
      restart()
      await folder.refresh()

      expect(told().join('\n')).toContain('create file a.txt at')
      expect(stored.get('a')?.toString()).toBe('saved while closed')
    })

    it("sends no save of bytes whose put failed at a start where another device's later version comes in that start, and sends a save made after it", async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved while closed')
      noted('a.txt', R.write, T)
      fails.add('create')
      library = [item('a', 'a.txt', { contentVersion: 'v2', modifiedAt: T + 60_000 })]

      restart()
      await folder.refresh()
      await settled()

      expect(called('write')).toEqual([])
      write('a.txt', 'saved again while running')
      await folder.examine('a.txt')
      expect(told()).toContain('write a over v1')
      expect(stored.get('a')?.toString()).toBe('saved again while running')
      endsUnsettled('the file whose put failed waits for the next start')
    })

    it("sends a save made while closed again over the version it was edited from, where the start before stopped during its put and another device's later version of the same size is at its path", async () => {
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      write('a.txt', 'saved while closed')
      noted('a.txt', R.write, T)
      const size = statSync(abs('a.txt')).size
      const row = agreed.get('a')
      if (!row) throw new Error('No row for a')
      // Stopped after the put was saved and before the daemon took the bytes.
      const version = versionOf('saved while closed')
      agreed.setSavedPut({ ref: row.ref, born: row.born, path: 'a.txt', at: T, size, version })
      library = [item('a', 'a.txt', { contentVersion: 'v2', size, modifiedAt: T + 60_000 })]

      restart()
      await folder.refresh()

      expect(called('create').map((c) => c[4])).toEqual([{ at: T, base: 'v1' }])
      endsUnsettled('the daemon stand-in keeps no past versions')
    })

    it('leaves a file saved by replacement while closed whose put fails at a start where it is, for the next start, where another device renamed the file', async () => {
      records = null
      await start([item('a', 'a.txt'), dir('dir:d', 'docs')])
      await read('a', 'a.txt', 'old!')
      renameSync(abs('a.txt'), join(base, 'a.bak'))
      writeFileSync(abs('a.txt'), 'saved while closed')
      rmSync(abs('docs'), { recursive: true })
      library = [item('a', 'b.txt'), dir('dir:d', 'docs')]
      fails.add('create')

      restart()
      await folder.refresh()
      await settled()

      expect(called('write')).toEqual([])
      expect(shown()).toEqual({ 'a.txt': 'plain', 'b.txt': 'a\nv1' })
      endsUnsettled('the file whose put failed waits for the next start')
    })

    it('sends a rename made while closed of a file saved by replacement whose put failed at the start before, with the bytes the put did not send', async () => {
      records = null
      await start([item('a', 'a.txt')])
      await read('a', 'a.txt', 'old!')
      rmSync(abs('a.txt'))
      writeFileSync(abs('a.txt'), 'saved while closed')
      fails.add('create')
      restart()
      await folder.refresh()
      fails.delete('create')
      renameSync(abs('a.txt'), abs('b.txt'))

      calls.length = 0
      restart()
      await folder.refresh()

      expect(told()).toContain('a to b.txt at start')
      expect(stored.get('a')?.toString()).toBe('saved while closed')
    })

    it('saves at a checkpoint the journal position read at the checkpoint before it, so a rename whose callback had not come by then is sent at the next start', async () => {
      await start([item('a', 'a.txt')])
      await folder.checkpoint(position())
      renameSync(abs('a.txt'), abs('b.txt'))
      noted('b.txt', R.newName, T)
      // Windows calls back about a rename once it is made, and the provider
      // is ended before it takes that callback.
      await folder.checkpoint(position())

      restart()
      await folder.refresh()

      expect(told()).toContain(`a to b.txt at ${T}`)
      expect(Object.keys(shown())).toEqual(['b.txt'])
    })

    it('sends a rename made while closed in a folder another device renamed, where the start before stopped as it gave the folder its new id', async () => {
      records = null
      await start([
        dir('dir:d', 'docs'),
        item('a', 'a.txt', { parentId: 'dir:d' }),
        item('b', 'b.txt', { parentId: 'dir:d' }),
      ])
      renameSync(abs('docs'), abs('papers'))
      // Another device renamed docs, and the library keeps the folder under a new id.
      library = [
        dir('dir:x', 'other'),
        item('a', 'a.txt', { parentId: 'dir:x' }),
        item('b', 'b.txt', { parentId: 'dir:x' }),
      ]
      restart()
      const writeRow = agreed.write.bind(agreed)
      spyOn(agreed, 'write').mockImplementation((row) => {
        // The batch made papers as dir:papers, and the provider stops as its row is written.
        if (row.id === 'dir:papers') throw new Error('stopped')
        writeRow(row)
      })
      await folder.refresh().catch(() => {})
      renameSync(abs('papers/a.txt'), abs('papers/c.txt'))

      restart()
      await folder.refresh()

      expect(library.find((i) => i.id === 'a')?.name).toBe('c.txt')
      expect(Object.keys(shown()).sort()).toEqual([
        'other',
        'papers',
        'papers/b.txt',
        'papers/c.txt',
      ])
    })
  })

  describe('a junction or link in the folder to a folder outside it', () => {
    const docs = [dir('dir:d', 'docs'), item('a', 'a.txt', { parentId: 'dir:d' })]

    it.each<{
      name: string
      /** The library the folder starts over. */
      items: ProviderItem[]
      /** The path the link replaces. */
      at: string
      /** Made before the folder starts, as while the provider was not running. */
      early?: true
      /** Runs once the folder has started, before the link is made. */
      arrange?: () => Promise<unknown>
      /** What a program puts in the folder outside, through the link. */
      put?: (outside: string) => void
      act: (outside: string) => Promise<unknown>
      /** Checks, given the folder outside and what `act` answered. */
      check: (outside: string, answered: unknown) => void
    }>([
      {
        name: 'does not move a file through a folder replaced by a link to outside',
        items: docs,
        at: 'docs',
        put: (outside) => writeFileSync(join(outside, 'a.txt'), 'not the library'),
        act: () => folder.changes(changesOf([dir('dir:d', 'docs'), item('a', 'a.txt')])),
        check: (outside) => {
          expect(readFileSync(join(outside, 'a.txt'), 'utf8')).toBe('not the library')
          expect(readdirSync(root)).toEqual(['docs'])
        },
      },
      {
        name: 'does not make a placeholder in a folder replaced by a link to outside',
        items: [dir('dir:d', 'docs')],
        at: 'docs',
        act: () => folder.changes(changesOf([item('a', 'a.txt', { parentId: 'dir:d' })])),
        check: (outside) => expect(readdirSync(outside)).toEqual([]),
      },
      {
        name: 'does not send a file reached through a folder replaced by a link to outside',
        items: docs,
        at: 'docs',
        arrange: () => read('a', 'docs/a.txt', 'old!'),
        put: (outside) => writeFileSync(join(outside, 'a.txt'), 'not the library'),
        act: async () => {
          await folder.examine('docs/a.txt')
          await folder.answer('resend', ['a'])
          await renamesSent()
          return folder.answer('list', [])
        },
        check: (_, listed) => {
          expect(called('write')).toEqual([])
          expect(listed).toEqual([])
        },
      },
      {
        name: 'does not dehydrate a file reached through a folder replaced by a link to outside',
        items: docs,
        at: 'docs',
        put: (outside) => {
          placeholder(join(outside, 'a.txt'), 'theirs')
          windows.of(join(outside, 'a.txt'))!.hydrated = true
        },
        act: () => folder.answer('dehydrate', ['a']),
        check: (outside, answered) => {
          expect(answered).toEqual({ a: 'done' })
          expect(windows.of(join(outside, 'a.txt'))?.hydrated).toBe(true)
        },
      },
      {
        name: 'leaves a folder linked in from outside before a start, and what is in it, alone',
        items: [item('a', 'a.txt')],
        at: 'linked',
        early: true,
        put: (outside) => placeholder(join(outside, 'x.txt'), 'x\nv1'),
        act: async (outside) => {
          expect(existsSync(join(outside, 'x.txt'))).toBe(true)
          return prune(windows.cloud, root)
        },
        check: (outside, pruned) => {
          expect(pruned).toBe('unsent')
          expect(existsSync(join(outside, 'x.txt'))).toBe(true)
        },
      },
      {
        name: 'sends nothing for a folder linked in from outside while it runs',
        items: [item('a', 'a.txt')],
        at: 'linked',
        put: (outside) => writeFileSync(join(outside, 'x.txt'), 'not the library'),
        act: () => folder.examine('linked'),
        check: (outside) => {
          expect(called('create')).toEqual([])
          expect(readFileSync(join(outside, 'x.txt'), 'utf8')).toBe('not the library')
        },
      },
    ])('$name', async ({ items, at, early, arrange, put, act, check }) => {
      endsUnsettled('the provider leaves a folder replaced by a link to outside as it is')
      let outside = ''
      const link = () => {
        outside = linkOutside(at)
        put?.(outside)
      }
      if (early) link()
      await start(items)
      await arrange?.()
      if (!early) link()

      const answered = await act(outside)

      check(outside, answered)
    })
  })
})
