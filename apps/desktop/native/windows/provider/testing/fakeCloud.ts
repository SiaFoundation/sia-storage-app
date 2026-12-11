/*
 * Windows' Cloud Files stood in for over a real directory, for the folder's
 * unit tests and the random run of the provider (`randomProvider.ts`).
 * `fakeCloud` keeps what Cloud Files keeps for a file, by reference number, so a
 * rename keeps a placeholder and a file written in its place is a plain one,
 * as on Windows. A placeholder has its full size and its own time from the
 * start, and fetching its bytes changes neither, also as on Windows. A
 * file's USN moves as NTFS moves it: for a change to its placeholder or a
 * pin, for a program's first write since the file's last close record, and
 * for that program's close. A program's later writes through the same open
 * file move it only once a close record was written in between, as taking
 * the USN does. An update or convert given a USN other than the file's is
 * not made.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { CloudEvent, CloudFiles } from '../cloudFiles'

export type Held = {
  identity: string
  inSync: boolean
  hydrated: boolean
  pinned: boolean
  unpinned: boolean
}

export function fakeCloud() {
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
