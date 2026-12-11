/*
 * A seeded random check of the missed-changes pass (`missedChanges.ts`) against a
 * real core library on an in-memory database, for `missedChanges.test.ts` and
 * the long run in `longRun.ts`.
 *
 * A seed makes a folder and a random sequence of what a person does in File
 * Explorer while the provider is not running: new files, saves in place and
 * by replacement, renames and moves of files and folders, moves out of and
 * into the folder of files and folders, deletes, trips through the Recycle
 * Bin, new folders, a folder replaced by a copy of itself, two changes in
 * the same millisecond and a journal lost. Now and then a folder holds a few
 * hundred files. The folder is a volume held in memory, which logs the
 * change journal records NTFS would and keeps each file's creation time
 * across a save by replacement as NTFS does, and the pass reads them through
 * the real journal reader.
 *
 * `check` holds that after the pass the library's live files are the
 * folder's files, at the same paths with the same bytes, and each file the
 * library had, at the start or from a start that stopped, is in the trash
 * exactly when it is gone. It also holds that the batch sent again where the
 * app sends it again, once it is answered and before its rows are written,
 * changes nothing. With `crash` the pass stops at a random point, a row
 * write included, the person goes on, and the next start still gives the
 * same. `checkOrders` has another device change the starting files at times
 * close to this PC's, with its changes reaching the library as sync-down
 * writes them before the batch, between the batch and the puts, or after the
 * puts, and holds that the library's synced state ends the same in all
 * three.
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, setSystemTime } from 'bun:test'
import { createAppService } from '@siastorage/core/app'
import { runMigrations } from '@siastorage/core/db'
import { coreMigrations, sortMigrations } from '@siastorage/core/db/migrations'
import { syncDownEventsBatch } from '@siastorage/core/services/syncDownEvents'
import { type ProviderItem, WORKING_SET_ID } from '@siastorage/core/types'
import { createBunDatabase } from '@siastorage/node-adapters/bunDatabase'
import { createNodeCryptoAdapter } from '@siastorage/node-adapters/crypto'
import { createNodeFsIO } from '@siastorage/node-adapters/fsIO'
import { createInMemoryStorage } from '@siastorage/node-adapters/storage'
import { createEmptyIndexerStorage, MockSdk } from '@siastorage/sdk-mock'
import { byPath, sendMissedChanges } from '../missedChanges'
import { type JournalRecord, readSince, type ChangeJournal } from '../journal'
import { openAgreedState, type AgreedState } from '../agreedState'
import type { FolderNode } from '../stateDiff'

const START = 1_800_000_000_000
/** The USN_REASON bits NTFS records for a write, a make, a delete and the two halves of a rename. */
export const R = { write: 0x2, create: 0x100, delete: 0x200, oldName: 0x1000, newName: 0x2000 }
const ROOT = '1'
const BIN = '2'
const OUT = '3'

export function random(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  return { int, pick: <T>(list: T[]): T => list[Math.floor(next() * list.length)], next }
}

/**
 * Gives every row the library makes from here on a counter id rather than
 * the app's random one, which breaks a tie between two stamps the same way
 * in every order. For the long run only, since it holds for the process.
 */
export function useCounterIds(): void {
  let made = 0
  mock.module('@siastorage/core/lib/uniqueId', () => ({ uniqueId: () => `uid-${++made}` }))
}

/** One thing a person does, at `at`. Paths are from the top of the folder, with '/'. */
export type Op = { at: number } & (
  | { kind: 'create' | 'edit' | 'swapSave'; rel: string; text: string }
  | { kind: 'move'; from: string; to: string }
  | { kind: 'moveOut' | 'delete' | 'mkdir' | 'replaceFolder'; rel: string }
  | { kind: 'moveIn'; name: string; rel: string }
  | { kind: 'recycle'; rel: string; slot: string }
  | { kind: 'restore'; slot: string; rel: string }
  | { kind: 'fill'; rel: string; count: number }
  | { kind: 'empty' | 'journalLost' }
)
type Body = Op extends infer O ? (O extends unknown ? Omit<O, 'at'> : never) : never

/**
 * Another device's change to a file the folder started with, by its id, as
 * it reaches this library: bytes saved, a rename or a trash of the file,
 * a new file in a folder, or a folder's files renamed or trashed with it.
 */
type Peer = { at: number } & (
  | { kind: 'edit' | 'rename' | 'trash'; file: string; text: string }
  | { kind: 'add'; folder: string; text: string }
  | { kind: 'folderRename' | 'folderTrash'; folder: string }
)

export type Scenario = {
  start: { rel: string; text?: string }[]
  /** Files outside the folder, by name, and folders, by name, with the files in them. */
  outside: Record<string, string | Record<string, string>>
  ops: Op[]
  peers: Peer[]
}

export const dirOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')
export const nameOf = (rel: string) => rel.slice(rel.lastIndexOf('/') + 1)
export const under = (rel: string, folder: string) => rel === folder || rel.startsWith(`${folder}/`)
export const join2 = (dir: string, name: string) => (dir === '' ? name : `${dir}/${name}`)
/** The content version the library names bytes by. */
export const hashOf = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`
/** The id of a file the folder starts with, which the library and the other device share. */
const startId = (rel: string) => `start:${rel}`

/** A folder to start with, what a person does to it, and another device's changes, for `seed`. */
export function plan(seed: number): Scenario {
  const r = random(seed)
  let named = 0
  const text = () => `bytes ${r.int(0, 1e9)}`
  const tree = new Map<string, string | undefined>()
  const start: Scenario['start'] = []
  const dirs = () => [...tree].filter(([, t]) => t === undefined).map(([k]) => k)
  const files = () => [...tree].filter(([, t]) => t !== undefined).map(([k]) => k)
  for (let i = r.int(1, 3); i > 0; i--) {
    const rel = join2(r.pick(['', ...dirs()]), `F${++named}`)
    tree.set(rel, undefined)
    start.push({ rel })
  }
  for (let i = r.int(2, 5); i > 0; i--) {
    const rel = join2(r.pick(['', ...dirs()]), `f${++named}.txt`)
    tree.set(rel, text())
    start.push({ rel, text: tree.get(rel) })
  }
  // Now and then a folder of a few hundred files.
  if (r.next() < 0.004) {
    const big = `B${++named}`
    tree.set(big, undefined)
    start.push({ rel: big })
    for (let i = r.int(150, 300); i > 0; i--) {
      const rel = `${big}/b${++named}.txt`
      tree.set(rel, text())
      start.push({ rel, text: tree.get(rel) })
    }
  }
  const startFiles = files()
  const startDirs = dirs()
  const outside: Scenario['outside'] = {
    'out1.txt': text(),
    'out2.txt': text(),
    OutDir: { 'o1.txt': text(), 'o2.txt': text() },
  }
  const outLeft = new Set(Object.keys(outside))
  const bin = new Map<string, { rel: string; taken: [string, string | undefined][] }>()
  const free = (rel: string) => ![...tree.keys()].some((k) => k.toLowerCase() === rel.toLowerCase())
  const take = (rel: string) => {
    const taken = [...tree].filter(([k]) => under(k, rel))
    for (const [k] of taken) tree.delete(k)
    return taken.map(([k, t]): [string, string | undefined] => [k.slice(rel.length), t])
  }
  let lost = false
  const make = (kind: string): Body | null => {
    const fs = files()
    const ds = dirs()
    switch (kind) {
      case 'create': {
        const rel = join2(r.pick(['', ...ds]), `n${++named}.txt`)
        tree.set(rel, text())
        return { kind, rel, text: tree.get(rel) as string }
      }
      case 'edit':
      case 'swapSave': {
        if (!fs.length) return null
        const rel = r.pick(fs)
        tree.set(rel, text())
        return { kind, rel, text: tree.get(rel) as string }
      }
      case 'move':
      case 'folderMove': {
        const pool = kind === 'move' ? fs : ds
        if (!pool.length) return null
        const from = r.pick(pool)
        const parent =
          r.next() < 0.5 ? dirOf(from) : r.pick(['', ...ds.filter((d) => !under(d, from))])
        const name =
          kind === 'move' && r.next() < 0.2
            ? nameOf(from).toUpperCase()
            : `${kind === 'move' ? 'm' : 'G'}${++named}${kind === 'move' ? '.txt' : ''}`
        const to = join2(parent, name)
        if (to === from || (!free(to) && to.toLowerCase() !== from.toLowerCase())) return null
        for (const [k, t] of take(from)) tree.set(to + k, t)
        return { kind: 'move', from, to }
      }
      case 'moveOut':
      case 'folderMoveOut': {
        const pool = kind === 'moveOut' ? fs : ds
        if (!pool.length) return null
        const rel = r.pick(pool)
        take(rel)
        return { kind: 'moveOut', rel }
      }
      case 'moveIn': {
        if (!outLeft.size) return null
        const name = r.pick([...outLeft])
        const rel = join2(r.pick(['', ...ds]), name)
        if (!free(rel)) return null
        const held = outside[name]
        if (typeof held === 'string') tree.set(rel, held)
        else {
          tree.set(rel, undefined)
          for (const [file, t] of Object.entries(held)) tree.set(`${rel}/${file}`, t)
        }
        outLeft.delete(name)
        return { kind, name, rel }
      }
      case 'delete':
      case 'folderDelete':
      case 'recycle':
      case 'folderRecycle': {
        const pool = kind.startsWith('folder') ? ds : fs
        if (!pool.length) return null
        const rel = r.pick(pool)
        const taken = take(rel)
        if (kind.endsWith('elete')) return { kind: 'delete', rel }
        const slot = `R${++named}`
        bin.set(slot, { rel, taken })
        return { kind: 'recycle', rel, slot }
      }
      case 'restore': {
        const slots = [...bin].filter(
          ([, b]) => free(b.rel) && (dirOf(b.rel) === '' || tree.has(dirOf(b.rel))),
        )
        if (!slots.length) return null
        const [slot, { rel, taken }] = r.pick(slots)
        for (const [k, t] of taken) tree.set(rel + k, t)
        bin.delete(slot)
        return { kind, slot, rel }
      }
      case 'empty': {
        if (!bin.size) return null
        bin.clear()
        return { kind }
      }
      case 'mkdir': {
        const rel = join2(r.pick(['', ...ds]), `G${++named}`)
        tree.set(rel, undefined)
        // Now and then filled with a few hundred files.
        if (r.next() >= 0.01) return { kind, rel }
        const count = r.int(100, 300)
        for (let i = 0; i < count; i++) tree.set(`${rel}/g${i}.txt`, `${rel} ${i}`)
        return { kind: 'fill', rel, count }
      }
      // The folder deleted and a copy of it made at its name, the same
      // files at the same paths with the same bytes.
      case 'replaceFolder': {
        if (!ds.length) return null
        return { kind, rel: r.pick(ds) }
      }
      case 'journalLost': {
        if (lost) return null
        lost = true
        return { kind }
      }
    }
    return null
  }
  const kinds = [
    'create',
    'edit',
    'swapSave',
    'move',
    'move',
    'folderMove',
    'moveOut',
    'folderMoveOut',
    'moveIn',
    'delete',
    'folderDelete',
    'recycle',
    'folderRecycle',
    'restore',
    'empty',
    'mkdir',
    'replaceFolder',
    'journalLost',
  ]
  const ops: Op[] = []
  let at = START + 100_000
  for (let i = r.int(2, 12); i > 0; i--) {
    // Two changes in the same millisecond, now and then.
    if (ops.length === 0 || r.next() >= 0.1) at += r.int(50, 60_000)
    for (let tries = 0; tries < 20; tries++) {
      const op = make(r.pick(kinds))
      if (op) {
        ops.push({ ...op, at } as Op)
        break
      }
    }
  }

  // One change from the other device to each file, as a device's later
  // change to a file replaces its own earlier one, at a time among this
  // PC's or close to one of this PC's own. Never in the same millisecond
  // as a change here, where the app's sync keeps whichever of two equal
  // stamps arrives second: at least 4 ms from each, past the 3 ms a save by
  // replacement spans.
  const peers: Peer[] = []
  const used = new Set<string>()
  const times = ops.map((op) => op.at)
  const apart = (t: number) => {
    while (times.some((op) => Math.abs(op - t) <= 3)) t += 4
    return t
  }
  const peerAt = () => apart(r.next() < 0.3 ? r.pick(times) : r.int(START + 50_000, at + 10_000))
  for (let i = r.int(0, 3); i > 0; i--) {
    const kind = r.pick(['edit', 'rename', 'trash', 'add', 'folderRename', 'folderTrash'] as const)
    if (kind === 'edit' || kind === 'rename' || kind === 'trash') {
      const file = startFiles.find((f) => !used.has(f) && r.next() < 0.5)
      if (!file) continue
      used.add(file)
      peers.push({ kind, file, text: text(), at: peerAt() })
      continue
    }
    const folder = r.pick(['', ...startDirs])
    if (kind === 'add') {
      peers.push({ kind, folder, text: text(), at: peerAt() })
      continue
    }
    if (folder === '') continue
    const inside = startFiles.filter((f) => under(f, folder))
    if (inside.some((f) => used.has(f))) continue
    for (const f of inside) used.add(f)
    peers.push({ kind, folder, at: peerAt() })
  }
  return { start, outside, ops, peers }
}

type Node = {
  ref: string
  parent: string
  name: string
  directory: boolean
  text?: string
  born: string
  id: string
  changed: boolean
  lineage: string
}
type Rec = JournalRecord

/** The folder held in memory, with the journal records NTFS would write for each change. */
function volume(born: 'distinct' | 'pairs') {
  let next = 100
  let made = 0
  const nodes = new Map<string, Node>()
  const records: Rec[] = []
  /** What a name in a folder held lately, which a file made there within 15 seconds takes the creation time of, as NTFS tunnels it. */
  const tunnel = new Map<string, { born: string; at: number }>()
  const kids = (parent: string) => [...nodes.values()].filter((n) => n.parent === parent)
  const find = (rel: string, from = ROOT) => {
    let at: Node | undefined
    let parent = from
    for (const part of rel.split('/')) {
      at = kids(parent).find((n) => n.name.toLowerCase() === part.toLowerCase())
      if (!at) throw new Error(`nothing at ${rel}`)
      parent = at.ref
    }
    return at as Node
  }
  const place = (rel: string) => ({
    parent: dirOf(rel) === '' ? ROOT : find(dirOf(rel)).ref,
    name: nameOf(rel),
  })
  const log = (n: Node, parent: string, time: number, reasons: number) =>
    records.push({ ref: n.ref, parent, time, reasons })
  const postOrder = (n: Node): Node[] => [...kids(n.ref).flatMap(postOrder), n]
  const node = (parent: string, name: string, directory: boolean, text?: string): Node => ({
    ref: String(next++),
    parent,
    name,
    directory,
    text,
    born: String(made++),
    id: '',
    changed: true,
    lineage: `l${next}`,
  })
  return {
    nodes,
    records,
    find,
    kids,
    postOrder,
    make(
      rel: string,
      directory: boolean,
      text: string | undefined,
      time: number,
      lineage?: string,
    ) {
      const { parent, name } = place(rel)
      const n = node(parent, name, directory, text)
      n.born = born === 'pairs' ? String(Math.floor((made - 1) / 2)) : `${time}.${made - 1}`
      if (lineage) n.lineage = lineage
      const t = tunnel.get(`${parent}/${name.toLowerCase()}`)
      if (t && time - t.at <= 15_000 && !directory) n.born = t.born
      nodes.set(n.ref, n)
      log(n, parent, time, R.create | (directory ? 0 : R.write))
      return n
    },
    move(n: Node, to: { parent: string; name: string }, time: number) {
      tunnel.set(`${n.parent}/${n.name.toLowerCase()}`, { born: n.born, at: time })
      log(n, n.parent, time, R.oldName)
      n.parent = to.parent
      n.name = to.name
      const t = tunnel.get(`${n.parent}/${n.name.toLowerCase()}`)
      if (t && time - t.at <= 15_000 && !n.directory) n.born = t.born
      log(n, n.parent, time, R.newName)
    },
    remove(n: Node, time: number) {
      tunnel.set(`${n.parent}/${n.name.toLowerCase()}`, { born: n.born, at: time })
      // Windows deletes what is in a folder one by one, just before the folder.
      for (const k of postOrder(n)) {
        log(k, k.parent, time, R.delete)
        nodes.delete(k.ref)
      }
    },
    place,
    /** A file outside the folder, or a folder with files, which a person can move in. */
    outside(name: string, held: string | Record<string, string>): Node {
      const n = node(
        OUT,
        name,
        typeof held !== 'string',
        typeof held === 'string' ? held : undefined,
      )
      nodes.set(n.ref, n)
      if (typeof held !== 'string') {
        for (const [file, text] of Object.entries(held)) {
          const k = node(n.ref, file, false, text)
          nodes.set(k.ref, k)
        }
      }
      return n
    },
  }
}

/** USN_RECORD_V2 with no name, as the unprivileged read hands it back. */
function encode(records: Rec[], from: number): Buffer {
  return Buffer.concat(
    records.slice(from - 1).map((rec, i) => {
      const b = Buffer.alloc(64)
      b.writeUInt32LE(64, 0)
      b.writeUInt16LE(2, 4)
      b.writeBigUInt64LE(BigInt(rec.ref), 8)
      b.writeBigUInt64LE(BigInt(rec.parent), 16)
      b.writeBigInt64LE(BigInt(from + i), 24)
      b.writeBigInt64LE(BigInt(rec.time) * 10000n + 116444736000000000n, 32)
      b.writeUInt32LE(rec.reasons >>> 0, 40)
      return b
    }),
  )
}

/** A volume whose change journal, with id `id`, holds `records`, the first at USN 1, for the journal reader. */
export function journalOver(records: Rec[], id = 1n): ChangeJournal {
  return {
    query: () => ({ id, first: 1n, next: BigInt(records.length + 1) }),
    read: (_id, from) => ({
      next: BigInt(records.length + 1),
      records: encode(records, Number(from)),
    }),
  }
}

let template: string | undefined
/** A core library on a database migrated once and copied for each run. */
export async function library(dir: string) {
  if (!template || !existsSync(template)) {
    template = join(mkdtempSync(join(tmpdir(), 'missed-template-')), 'library.db')
    const db = createBunDatabase(template)
    await runMigrations(db, sortMigrations(coreMigrations))
    await db.execAsync('PRAGMA wal_checkpoint(TRUNCATE)')
  }
  copyFileSync(template, join(dir, 'library.db'))
  mkdirSync(join(dir, 'files'), { recursive: true })
  mkdirSync(join(dir, 'handoff'), { recursive: true })
  const db = createBunDatabase(join(dir, 'library.db'))
  const sdk = new MockSdk(createEmptyIndexerStorage())
  const notUsed = () => {
    throw new Error('not used here')
  }
  const { service, internal } = createAppService({
    db,
    storage: createInMemoryStorage(),
    secrets: createInMemoryStorage(),
    crypto: createNodeCryptoAdapter(),
    fsIO: createNodeFsIO(join(dir, 'files')),
    downloadObject: { download: notUsed, downloadFromShareUrl: notUsed },
    uploader: { toFilePath: (uri: string) => uri.replace('file://', '') },
    sdkAuth: {
      createBuilder: async () => {},
      requestConnection: async () => '',
      waitForApproval: async () => {},
      connectWithKey: async () => false,
      register: async () => '',
      generateRecoveryPhrase: () => '',
      validateRecoveryPhrase: () => {},
      cancelAuth: () => {},
    },
    detectMimeType: async () => 'text/plain',
    handoffDir: join(dir, 'handoff'),
  })
  internal.setSdk(sdk as never)
  service.connection.setState({ isConnected: true })
  await service.settings.setIndexerURL('https://indexer.test')
  return { app: service, internal, sdk, db, dir }
}
export type Library = Awaited<ReturnType<typeof library>>

/** Every item `lib` lists, page by page. */
export async function listItems(lib: Library): Promise<ProviderItem[]> {
  const items: ProviderItem[] = []
  for (let cursor: string | undefined, done = false; !done;) {
    const page = await lib.app.provider.list(WORKING_SET_ID, cursor)
    items.push(...page.items)
    cursor = page.cursor
    done = page.anchor !== undefined
  }
  return items
}

let events = 0
/**
 * Has `files`, as another device published them, reach `lib` as sync-down
 * writes them. Each event is a millisecond after the one before, since one
 * in the millisecond the last sync-down ended at is lost to its cursor when
 * its random object id sorts first.
 */
export async function receive(lib: Library, files: Record<string, unknown>[]): Promise<void> {
  if (files.length === 0) return
  for (const metadata of files) {
    lib.sdk.injectObject({
      at: new Date(START + ++events),
      metadata: {
        type: 'text/plain',
        kind: 'file',
        size: 1,
        trashedAt: null,
        createdAt: START,
        ...metadata,
      } as never,
    })
  }
  const signal = new AbortController().signal
  while ((await syncDownEventsBatch(signal, lib.app, lib.internal)) === 0) {}
}

/** The other device's versions for `peers`, against the files the folder started with. */
function peerVersions(start: Scenario['start'], peers: Peer[]): Record<string, unknown>[] {
  const texts = new Map(start.flatMap((s) => (s.text === undefined ? [] : [[s.rel, s.text]])))
  const versions: Record<string, unknown>[] = []
  const known = (rel: string, at: number, over: Record<string, unknown>) =>
    versions.push({
      id: startId(rel),
      name: nameOf(rel),
      directory: dirOf(rel),
      hash: hashOf(texts.get(rel) as string),
      updatedAt: at,
      ...over,
    })
  for (const [n, peer] of peers.entries()) {
    if (peer.kind === 'rename') known(peer.file, peer.at, { name: `peer${n}.txt` })
    else if (peer.kind === 'trash') known(peer.file, peer.at, { trashedAt: peer.at })
    else if (peer.kind === 'edit') {
      const where = { name: nameOf(peer.file), directory: dirOf(peer.file) }
      versions.push({ id: `peer:${n}`, ...where, hash: hashOf(peer.text), updatedAt: peer.at })
    } else if (peer.kind === 'add') {
      const where = { name: `peer${n}.txt`, directory: peer.folder, hash: hashOf(peer.text) }
      versions.push({ id: `peer:${n}`, ...where, createdAt: peer.at, updatedAt: peer.at })
    } else if (peer.kind === 'folderRename' || peer.kind === 'folderTrash') {
      for (const rel of texts.keys()) {
        if (!under(rel, peer.folder)) continue
        if (peer.kind === 'folderTrash') {
          known(rel, peer.at, { trashedAt: peer.at, trashedFolder: peer.folder })
        } else known(rel, peer.at, { directory: `P${n}${dirOf(rel).slice(peer.folder.length)}` })
      }
    }
  }
  return versions
}

/**
 * A folder over `lib` with rows, as a provider that has placed every item
 * leaves it. The library has the files from another device, under their
 * `startId`, and the folders, which do not sync, as made here.
 */
export async function world(
  lib: Library,
  start: Scenario['start'],
  opts: { born?: 'distinct' | 'pairs' } = {},
) {
  const v = volume(opts.born ?? 'distinct')
  const agreed: AgreedState = openAgreedState(join(lib.dir, 'agreed.db'))
  const pathOf = (n: Node): string =>
    n.parent === ROOT ? n.name : `${pathOf(v.nodes.get(n.parent) as Node)}/${n.name}`
  const inRoot = (n: Node): boolean =>
    n.parent === ROOT || (v.nodes.has(n.parent) && inRoot(v.nodes.get(n.parent) as Node))
  let staged = 0
  /**
   * The library's folder at `dir`, made where it is missing, with a pending
   * row for each folder on the way the rows do not have, as the provider's
   * put finds its folders and makes their placeholders.
   */
  const folderId = async (dir: string): Promise<string | null> => {
    let parent: string | null = null
    let at = ''
    for (const name of dir.split('/').filter(Boolean)) {
      at = join2(at, name)
      const made: ProviderItem = await lib.app.provider.create(parent, name, 'dir')
      const node = [...v.nodes.values()].find((n) => n.directory && inRoot(n) && pathOf(n) === at)
      if (!agreed.get(made.id)) {
        const folder = { id: made.id, parentId: parent, name, directory: true, version: '' }
        agreed.write({ ...folder, ref: node?.ref ?? '', born: node?.born ?? '', state: 'pending' })
      }
      parent = made.id
    }
    return parent
  }
  const create = async (rel: string, text: string, at?: number, base?: string | null) => {
    const parent = await folderId(dirOf(rel))
    const copy = join(lib.dir, 'handoff', `staged-${++staged}`)
    writeFileSync(copy, text)
    const saved = at === undefined ? undefined : { at, base: base ?? null }
    return lib.app.provider.create(parent, nameOf(rel), 'file', copy, saved)
  }
  const list = () => listItems(lib)
  agreed.adopt('library')
  for (const s of start) if (s.text === undefined) await folderId(s.rel)
  await receive(
    lib,
    start.flatMap((s) =>
      s.text === undefined
        ? []
        : [
            {
              id: startId(s.rel),
              name: nameOf(s.rel),
              directory: dirOf(s.rel),
              hash: hashOf(s.text),
              updatedAt: START,
            },
          ],
    ),
  )
  for (const s of start) v.make(s.rel, s.text === undefined, s.text, START).changed = false
  /** The journal's id, which a journal deleted and made again changes. */
  let journalId = 1n
  let position = v.records.length + 1
  /** When the last change was made, after which the provider starts. */
  let clock = START
  /** The lineage of each file the library has had an id for, by that id. */
  const ids = new Map<string, string>()
  /** Makes the rows and placeholders what the library and the folder agree on, as the rebuild after the pass does. */
  async function agree() {
    const items = await list()
    const paths = byPath(items)
    const matched = new Set<string>()
    for (const n of v.nodes.values()) {
      if (!inRoot(n)) continue
      const item = paths.get(pathOf(n))
      // A plain file holding the item's bytes, as one back from the Recycle
      // Bin, the provider makes the item's placeholder again.
      if (!item || (!n.directory && n.changed && hashOf(n.text as string) !== item.contentVersion))
        continue
      matched.add(item.id)
      n.id = item.id
      n.changed = false
      if (!n.directory) ids.set(item.id, n.lineage)
      const { ref, born } = n
      agreed.write({
        id: item.id,
        parentId: item.parentId,
        name: item.name,
        directory: n.directory,
        version: n.directory ? '' : item.contentVersion,
        ref,
        born,
        state: 'placed',
      })
    }
    for (const row of agreed.all()) {
      if (row.state !== 'deleted' && !matched.has(row.id)) agreed.drop(row.id)
    }
    agreed.savePosition({ journal: String(journalId), usn: String(position) }, [])
  }
  await agree()

  const outside = new Map<string, Node>()
  const bin = new Map<string, Node>()
  function apply(op: Op) {
    const t = op.at
    clock = Math.max(clock, t + 10)
    switch (op.kind) {
      case 'create':
        v.make(op.rel, false, op.text, t)
        return
      case 'edit': {
        const n = v.find(op.rel)
        Object.assign(n, { text: op.text, changed: true })
        v.records.push({ ref: n.ref, parent: n.parent, time: t, reasons: R.write })
        return
      }
      case 'swapSave': {
        // Word's way: the new bytes to a temporary file, the original aside, the temporary file to its name, the original deleted.
        const n = v.find(op.rel)
        const temp = v.make(join2(dirOf(op.rel), `~WRD${t}.tmp`), false, op.text, t, n.lineage)
        v.move(n, { parent: n.parent, name: `~WRL${t}.tmp` }, t + 1)
        v.move(temp, v.place(op.rel), t + 2)
        v.remove(n, t + 3)
        return
      }
      case 'move': {
        const n = v.find(op.from)
        v.move(n, v.place(op.to), t)
        return
      }
      case 'moveOut': {
        const n = v.find(op.rel)
        v.move(n, { parent: OUT, name: `${n.ref}.out` }, t)
        return
      }
      case 'moveIn': {
        const n = outside.get(op.name) as Node
        v.move(n, v.place(op.rel), t)
        return
      }
      case 'delete':
        v.remove(v.find(op.rel), t)
        return
      case 'recycle': {
        const n = v.find(op.rel)
        v.move(n, { parent: BIN, name: op.slot }, t)
        // The Recycle Bin keeps what it holds as plain files and folders,
        // whose bytes the provider compares with their row's version.
        for (const k of v.postOrder(n)) k.id = ''
        bin.set(op.slot, n)
        return
      }
      case 'restore': {
        const n = bin.get(op.slot) as Node
        v.move(n, v.place(op.rel), t)
        bin.delete(op.slot)
        return
      }
      case 'empty':
        for (const n of bin.values()) v.remove(n, t)
        bin.clear()
        return
      case 'mkdir':
        v.make(op.rel, true, undefined, t)
        return
      case 'fill':
        v.make(op.rel, true, undefined, t)
        for (let i = 0; i < op.count; i++) {
          v.make(`${op.rel}/g${i}.txt`, false, `${op.rel} ${i}`, t)
        }
        return
      case 'replaceFolder': {
        const n = v.find(op.rel)
        const copies = v
          .postOrder(n)
          .filter((k) => k !== n)
          .map((k) => ({ rel: pathOf(k).slice(pathOf(n).length + 1), k }))
          .reverse()
        v.remove(n, t)
        v.make(op.rel, true, undefined, t + 1)
        for (const { rel, k } of copies) v.make(`${op.rel}/${rel}`, k.directory, k.text, t + 1)
        return
      }
      case 'journalLost':
        // Deleted and made again, as an administrator can: a new id, and no
        // record of what came before.
        journalId++
        v.records.length = 0
        return
    }
  }
  /**
   * The missed-changes pass, stopped by throwing at its `stopAt`th step when given:
   * a call to the library or a write of the rows. `between` runs once the
   * batch is answered, before the first put. With `resend` the batch is sent
   * a second time once it is answered, and answers whether that changed the
   * library. It runs at `before`, where given, which a change made after it
   * comes later than, and otherwise a second after the last change.
   */
  async function runPass(
    stopAt?: number,
    hooks: { between?: () => Promise<void>; resend?: boolean; before?: number } = {},
  ): Promise<{ resendChanged: boolean }> {
    let resendChanged = false
    let calls = 0
    // Every step after the stop fails too, as in a process that has ended.
    const step = () => {
      if (stopAt !== undefined && ++calls >= stopAt) throw new Error('stopped')
    }
    const stepping: AgreedState = {
      ...agreed,
      write: (row) => (step(), agreed.write(row)),
      drop: (id) => (step(), agreed.drop(id)),
      markDeleted: (id) => (step(), agreed.markDeleted(id)),
      setSent: (batch) => (step(), agreed.setSent(batch)),
      setSavedPut: (put) => (step(), agreed.setSavedPut(put)),
    }
    let between = hooks.between
    const reached = async () => {
      const run = between
      between = undefined
      await run?.()
    }
    // The root and what is in it now, and what the rows know, as the provider reads them.
    const refs = new Set([
      ROOT,
      ...[...v.nodes.values()].filter(inRoot).map((n) => n.ref),
      ...agreed.all().flatMap((row) => (row.ref ? [row.ref] : [])),
    ])
    /** Whether the pass found no row to compare, read as it reads the journal just before it compares. */
    let declined = false
    setSystemTime(new Date(Math.min(clock + 1_000, hooks.before ?? Infinity)))
    try {
      await sendMissedChanges({
        agreed: stepping,
        started: Date.now(),
        folder: () => {
          const items = new Map<string, FolderNode>()
          for (const n of v.nodes.values()) {
            if (!inRoot(n)) continue
            items.set(n.ref, {
              ref: n.ref,
              parent: n.parent,
              name: n.name,
              path: pathOf(n),
              directory: n.directory,
              born: n.born,
              id: n.id,
              changed: n.changed,
              size: n.text?.length ?? 0,
            })
          }
          return { root: ROOT, items }
        },
        journal: async () => {
          declined = !agreed.all().some((row) => row.state !== 'pending')
          const read = await readSince(journalOver(v.records, journalId), agreed.position(), refs)
          return 'gap' in read ? 'gap' : read.times
        },
        list: async () => {
          step()
          return list()
        },
        applyBatch: async (batch) => {
          step()
          const answer = await lib.app.provider.applyBatch(batch)
          if (hooks.resend) {
            const before = JSON.stringify(await libraryState(lib))
            await lib.app.provider.applyBatch(batch)
            resendChanged ||= JSON.stringify(await libraryState(lib)) !== before
          }
          step()
          await reached()
          return answer
        },
        put: async (put, sending) => {
          await reached()
          const n = v.nodes.get(put.ref) as Node
          sending({
            ref: put.ref,
            born: put.born,
            size: n.text?.length ?? 0,
            version: hashOf(n.text as string),
          })
          step()
          const item = await create(put.path, n.text as string, put.at, put.base ?? null)
          step()
          n.id = item.id
          n.changed = false
          ids.set(item.id, n.lineage)
          return item
        },
        retag: (id, item) => {
          for (const n of v.nodes.values()) {
            if (n.id !== id) continue
            n.id = item.id
            ids.set(item.id, n.lineage)
          }
          return true
        },
      })
      // The pass goes on past a put that fails, a stop at the last one included.
      step()
      await reached()
      // The pass leaves a folder with no row to compare to the provider's
      // rebuild, whose scan sends each file that changed as one made now.
      for (const n of declined ? v.nodes.values() : []) {
        if (n.directory || !n.changed || !inRoot(n)) continue
        const item = await create(pathOf(n), n.text as string)
        Object.assign(n, { id: item.id, changed: false })
        ids.set(item.id, n.lineage)
      }
      position = v.records.length + 1
      await agree()
    } finally {
      setSystemTime()
    }
    return { resendChanged }
  }
  return {
    v,
    agreed,
    list,
    apply,
    runPass,
    pathOf,
    inRoot,
    outsideNodes: outside,
    ids,
  }
}

/** Every live file's path and bytes, and every version in the trash, in words. */
export async function libraryState(lib: Library) {
  const rows = await lib.db.getAllAsync<{
    path: string
    hash: string
    trashed: number
    stackId: string
  }>(
    `SELECT coalesce(d.path || '/', '') || f.name AS path, f.hash, f.trashedAt IS NOT NULL AS trashed, f.stackId
     FROM files f LEFT JOIN directories d ON d.id = f.directoryId
     WHERE f.kind = 'file' AND f.deletedAt IS NULL AND (f.current = 1 OR f.trashedAt IS NOT NULL)`,
  )
  return rows
}

/**
 * What sync carries of the library: each live version by path, whether it
 * is current and its bytes, and each version in the trash by its bytes.
 * Where a version went to the trash from can differ, since another device's
 * rename older than a delete made here, arriving after it, loses to the
 * delete, as it does between running apps.
 */
async function syncedState(lib: Library): Promise<string[]> {
  const rows = await lib.db.getAllAsync<{ line: string }>(
    `SELECT CASE WHEN f.trashedAt IS NULL
         THEN 'live ' || coalesce(d.path || '/', '') || f.name || ' ' || f.current
         ELSE 'trash' END || ' ' || substr(f.hash, 8, 8) AS line
     FROM files f LEFT JOIN directories d ON d.id = f.directoryId
     WHERE f.kind = 'file' AND f.deletedAt IS NULL`,
  )
  return rows.map((r) => r.line).sort()
}

type Result = { seed: number; fails: string[]; ops: Op[] }

/** Runs `seed`'s plan on a fresh library and folder, and answers both and what to check. */
async function run(p: Scenario, dir: string) {
  const lib = await library(dir)
  const w = await world(lib, p.start)
  for (const [name, held] of Object.entries(p.outside)) {
    w.outsideNodes.set(name, w.v.outside(name, held))
  }
  return { lib, w }
}

/** Runs `seed`, and answers which of its checks failed. */
export async function check(seed: number, opts: { crash?: boolean } = {}): Promise<Result> {
  const p = plan(seed)
  const dir = mkdtempSync(join(tmpdir(), 'missed-'))
  const fails = new Set<string>()
  try {
    const { lib, w } = await run(p, dir)
    let cut = opts.crash ? Math.max(1, Math.floor(p.ops.length / 2)) : p.ops.length
    // The stopped start comes between two changes made at different times.
    while (cut < p.ops.length && p.ops[cut].at === p.ops[cut - 1].at) cut++
    /** Files saved by replacement, which gives them a new reference number. */
    const replaced = new Set<string>()
    const apply = (op: Op) => {
      if (op.kind === 'swapSave') replaced.add(w.v.find(op.rel).lineage)
      w.apply(op)
    }
    for (const op of p.ops.slice(0, cut)) apply(op)
    /** The ids of files saved by replacement whose delete a stopped start sent. */
    const replacedAndDeleted = new Set<string>()
    if (opts.crash) {
      // Between the last change before it and the first after, which are at
      // least 50 ms apart.
      const next = p.ops[cut]?.at
      const startedAt = next ? Math.floor((p.ops[cut - 1].at + next) / 2) + 5 : undefined
      await w.runPass(1 + (seed % 13), { before: startedAt }).catch((e) => {
        if ((e as Error).message !== 'stopped') throw e
      })
      const deleted = new Set([
        ...w.agreed.all().flatMap((row) => (row.state === 'deleted' ? [row.id] : [])),
        ...(w.agreed.sent()?.batch.files.flatMap((f) => (f.to === null ? [f.id] : [])) ?? []),
      ])
      const before = new Map(w.ids)
      for (const op of p.ops.slice(cut)) apply(op)
      for (const [id, lineage] of before) {
        if (replaced.has(lineage) && deleted.has(id)) replacedAndDeleted.add(id)
      }
    }
    const { resendChanged } = await w.runPass(undefined, { resend: true })
    if (resendChanged) fails.add('batch sent again changed the library')

    // The live files are the folder's.
    const live = new Map<string, string>()
    for (const n of w.v.nodes.values())
      if (!n.directory && w.inRoot(n)) live.set(w.pathOf(n), hashOf(n.text as string))
    const state = await libraryState(lib)
    const shown = new Map(state.filter((s) => !s.trashed).map((s) => [s.path, s.hash]))
    for (const [path, hash] of live) {
      if (!shown.has(path)) fails.add('missing')
      else if (shown.get(path) !== hash) fails.add('bytes')
    }
    for (const path of shown.keys()) if (!live.has(path)) fails.add('extra')
    // And each file the library had, from the start or from a start that
    // stopped, is in the trash exactly when it is gone. A file saved by
    // replacement before its delete was sent, or after it was put back, has
    // a reference number its deleted row does not hold. Put back, it comes
    // back as a new file, and the original stays in the trash.
    const there = new Set([...w.v.nodes.values()].filter((n) => w.inRoot(n)).map((n) => n.lineage))
    for (const [id, lineage] of w.ids) {
      const kept = there.has(lineage) && !replacedAndDeleted.has(id)
      const stack = state.filter((s) => s.stackId === id)
      const isLive = stack.some((s) => !s.trashed)
      if (kept && !isLive) fails.add('trashed but there')
      if (!kept && (isLive || !stack.some((s) => s.trashed))) fails.add('gone but not in the trash')
    }
    w.agreed.close()
  } catch (e) {
    fails.add(`error: ${(e as Error).message}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return { seed, fails: [...fails], ops: p.ops }
}

/** Where another device's changes reach the library, against this PC's missed-changes pass. */
const ARRIVALS = ['before the batch', 'between the batch and its puts', 'after the puts'] as const

/**
 * Runs `seed` with another device's changes reaching the library at each
 * point of `ARRIVALS`, and answers the arrivals whose synced state differs
 * from the first's.
 */
export const checkOrders = (seed: number) => arrivals(plan(seed), seed)

/** Runs `p` as `checkOrders` runs a seed's plan, with the synced state of each arrival. */
export async function arrivals(p: Scenario, seed = 0): Promise<Result & { states: string[][] }> {
  const fails: string[] = []
  const states: string[][] = []
  const peers = peerVersions(p.start, p.peers)
  for (const arrival of ARRIVALS) {
    const dir = mkdtempSync(join(tmpdir(), 'missed-orders-'))
    try {
      const { lib, w } = await run(p, dir)
      for (const op of p.ops) w.apply(op)
      const deliver = () => receive(lib, peers)
      if (arrival === ARRIVALS[0]) await deliver()
      await w.runPass(undefined, arrival === ARRIVALS[1] ? { between: deliver } : {})
      if (arrival === ARRIVALS[2]) await deliver()
      states.push(await syncedState(lib))
      w.agreed.close()
    } catch (e) {
      fails.push(`${arrival}: error: ${(e as Error).message}`)
      states.push([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  for (const [i, state] of states.entries()) {
    if (i > 0 && JSON.stringify(state) !== JSON.stringify(states[0])) fails.push(ARRIVALS[i])
  }
  return { seed, fails, ops: p.ops, states }
}

/** Seeds `from` to `from + count - 1`, and the ones that failed `check`, or with `orders` `checkOrders`. */
export async function checkMany(
  count: number,
  from: number,
  opts: { crash?: boolean; orders?: boolean } = {},
) {
  const failed: Result[] = []
  for (let seed = from; seed < from + count; seed++) {
    const result = opts.orders ? await checkOrders(seed) : await check(seed, opts)
    if (result.fails.length) failed.push(result)
  }
  return failed
}
