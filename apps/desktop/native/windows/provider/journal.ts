/*
 * The NTFS change journal of the volume the folder is on, read for when
 * each change made in the folder while the provider was not running was
 * made.
 *
 * NTFS writes a record to the journal for every change to every file on the
 * volume: the file's reference number, its folder's, the time and the
 * reasons. An ordinary user can read it through a handle to any folder on
 * the volume opened to read its attributes (FSCTL_READ_UNPRIVILEGED_USN_JOURNAL,
 * which leaves the names out). A handle to the volume itself would need
 * administrator rights. A caller saves the position `currentPosition`
 * answers once it has handled the folder's changes, and passes it back to
 * `readSince` at the next start, so the records it finds are the changes
 * made in between.
 *
 * The journal has a fixed size and drops its oldest records as it fills, and
 * an administrator can delete it or make it again. Reading from a position
 * below its oldest record fails, and a journal made again has a new id and
 * starts its positions over, where a read from the old position with the new
 * id finds nothing and reports no error. So the id is compared before
 * anything is read, and any position the journal cannot answer for is a gap,
 * for which the caller has no times. The records carry no names, so the
 * reader keeps only `ChangeTimes` per file or folder.
 */
import { dlopen, ptr } from 'bun:ffi'
import { logger } from '@siastorage/logger'

/** A position in the journal: its id and the USN of the next record, as decimal strings. */
export type JournalPosition = { journal: string; usn: string }

/** The journal as FSCTL_QUERY_USN_JOURNAL describes it. */
export type JournalState = { id: bigint; first: bigint; next: bigint }

/** The two calls the reader makes on the volume, so a test can stand in for it. */
export type ChangeJournal = {
  /** The journal, or the Windows error the query failed with. */
  query(): JournalState | { error: number }
  /** The records from `start` as the call hands them back, or the Windows error. */
  read(id: bigint, start: bigint): { next: bigint; records: Buffer } | { error: number }
}

/** What the journal says of one file or folder, times in milliseconds since 1970. */
export type ChangeTimes = {
  /** The last time it was renamed or moved inside the sync root, back into it included. */
  renamed?: number
  /** The last time its bytes were written, its creation included. */
  written?: number
  /**
   * When it was deleted, or left the sync root where it has not come back
   * since. A file sent to the Recycle Bin and emptied from it later keeps
   * the time it left.
   */
  gone?: number
  /** The reference number of the folder its last record inside the sync root had it in. */
  parent?: string
}

/**
 * Why the journal cannot say when the changes since a position were made: no
 * position was saved, the journal has dropped records past it, it was
 * deleted, it was made again, or it could not be read.
 */
type JournalGap = 'no-position' | 'overflow' | 'deleted' | 'recreated' | 'unreadable'

/** USN_REASON bits. */
const REASON = {
  dataOverwrite: 0x1,
  dataExtend: 0x2,
  dataTruncation: 0x4,
  create: 0x100,
  delete: 0x200,
  renameNewName: 0x2000,
}
const WRITTEN = REASON.dataOverwrite | REASON.dataExtend | REASON.dataTruncation | REASON.create

/** ERROR_JOURNAL_NOT_ACTIVE and ERROR_JOURNAL_DELETE_IN_PROGRESS. */
const NO_JOURNAL = [1179, 1178]
/** ERROR_JOURNAL_ENTRY_DELETED: the position is below the journal's oldest record. */
const ENTRY_DELETED = 1181

/** A Windows file time, 100 ns ticks since 1601, in milliseconds since 1970. */
const fromFileTime = (ticks: bigint) => Number((ticks - 116444736000000000n) / 10000n)

export type JournalRecord = {
  ref: string
  parent: string
  time: number
  reasons: number
}

/**
 * The records in a buffer FSCTL_READ_UNPRIVILEGED_USN_JOURNAL filled, after
 * the next USN in its first 8 bytes. USN_RECORD_V2 holds 64-bit reference
 * numbers and V3 128-bit ones whose low 64 bits are the V2 value. V4 records,
 * which only a journal with range tracking writes, are skipped.
 */
export function parseRecords(buffer: Buffer): (JournalRecord & { usn: bigint })[] {
  const records: (JournalRecord & { usn: bigint })[] = []
  for (let at = 0; at + 8 <= buffer.length;) {
    const length = buffer.readUInt32LE(at)
    if (length === 0) break
    const major = buffer.readUInt16LE(at + 4)
    if (major === 2) {
      records.push({
        ref: buffer.readBigUInt64LE(at + 8).toString(),
        parent: buffer.readBigUInt64LE(at + 16).toString(),
        usn: buffer.readBigInt64LE(at + 24),
        time: fromFileTime(buffer.readBigInt64LE(at + 32)),
        reasons: buffer.readUInt32LE(at + 40),
      })
    } else if (major === 3) {
      records.push({
        // Little-endian, the first 8 bytes of a 128-bit reference number are
        // its low 64 bits, the V2 value and what `stat` reports as the inode.
        ref: buffer.readBigUInt64LE(at + 8).toString(),
        parent: buffer.readBigUInt64LE(at + 24).toString(),
        usn: buffer.readBigInt64LE(at + 40),
        time: fromFileTime(buffer.readBigInt64LE(at + 48)),
        reasons: buffer.readUInt32LE(at + 56),
      })
    }
    at += length
  }
  return records
}

/**
 * Adds a record to what is known of its file or folder. `inside` holds the
 * reference numbers of the sync root and what is in it, what was made or
 * moved in since included, which tell a move out of the root from one
 * within it.
 */
export function addTimes(
  times: Map<string, ChangeTimes>,
  record: JournalRecord,
  inside: ReadonlySet<string>,
): void {
  const known = times.get(record.ref) ?? {}
  const within = inside.has(record.parent)
  if (within) known.parent = record.parent
  if (record.reasons & REASON.renameNewName) {
    if (within) {
      known.renamed = record.time
      delete known.gone
    } else known.gone ??= record.time
  }
  if (record.reasons & REASON.delete) known.gone ??= record.time
  if (record.reasons & WRITTEN) known.written = record.time
  times.set(record.ref, known)
}

/** Where the journal is now, to save once the folder's changes up to here are handled. */
export function currentPosition(volume: ChangeJournal): JournalPosition | null {
  const state = volume.query()
  if ('error' in state) return null
  return { journal: state.id.toString(), usn: state.next.toString() }
}

/**
 * What the journal says of the sync root and each file or folder in `refs`,
 * and of what was made or moved into the root since, from the records since
 * `from` up to `until`, or up to where the journal is now without one.
 * Answers a gap instead where the journal cannot cover the whole stretch.
 */
export async function readSince(
  volume: ChangeJournal,
  from: JournalPosition | null,
  refs: ReadonlySet<string>,
  until?: JournalPosition | null,
): Promise<{ times: Map<string, ChangeTimes> } | { gap: JournalGap }> {
  if (!from) return { gap: 'no-position' }
  const state = volume.query()
  if ('error' in state) return { gap: NO_JOURNAL.includes(state.error) ? 'deleted' : 'unreadable' }
  if (state.id.toString() !== from.journal) return { gap: 'recreated' }
  let usn = BigInt(from.usn)
  if (usn < state.first) return { gap: 'overflow' }
  if (usn > state.next) return { gap: 'recreated' }
  if (until && until.journal !== from.journal) return { gap: 'recreated' }
  // A read hands back every record written up to the moment it runs, past
  // `state.next` and `until` too.
  const end = until && BigInt(until.usn) < state.next ? BigInt(until.usn) : state.next
  const times = new Map<string, ChangeTimes>()
  // The sync root and what is in it, what was made or moved in since included.
  const tree = new Set(refs)
  // What left the tree by a move into a folder that had left it before, by
  // that folder. The folder coming back brings them back, or a later delete
  // of one would be sent at the time it left.
  const into = new Map<string, string>()
  const bringBack = (folder: string) => {
    for (const [ref, at] of into) {
      if (at !== folder) continue
      into.delete(ref)
      tree.add(ref)
      delete times.get(ref)?.gone
      bringBack(ref)
    }
  }
  while (usn < end) {
    const read = volume.read(state.id, usn)
    if ('error' in read) return { gap: read.error === ENTRY_DELETED ? 'overflow' : 'unreadable' }
    for (const record of parseRecords(read.records)) {
      if (record.usn >= end) break
      const known = tree.has(record.ref)
      const moved = (record.reasons & REASON.renameNewName) !== 0
      if (tree.has(record.parent)) {
        tree.add(record.ref)
        into.delete(record.ref)
        if (moved) bringBack(record.ref)
      } else if (moved) {
        // A folder moved out of the root leaves the tree, so a later move
        // into it reads as leaving the root.
        const followed = known || into.has(record.ref) || into.has(record.parent)
        tree.delete(record.ref)
        if (followed) into.set(record.ref, record.parent)
        else into.delete(record.ref)
      } else if (record.reasons & REASON.delete) into.delete(record.ref)
      if (known || tree.has(record.ref)) addTimes(times, record, tree)
    }
    if (read.next <= usn) break
    usn = read.next
    // A journal of many records can take seconds to read, and Explorer's
    // reads and the daemon's questions wait meanwhile.
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return { times }
}

/** FSCTL_QUERY_USN_JOURNAL and FSCTL_READ_UNPRIVILEGED_USN_JOURNAL. */
const QUERY = 0x900f4
const READ = 0x903ab
const READ_BYTES = 64 * 1024

/**
 * The journal of the volume `folder` is on, through a handle to the folder,
 * which `close` closes. Null where it cannot be opened.
 */
export function openJournal(folder: string): (ChangeJournal & { close(): void }) | null {
  const kernel = dlopen('kernel32.dll', {
    CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'i64' },
    DeviceIoControl: {
      args: ['i64', 'u32', 'ptr', 'u32', 'ptr', 'u32', 'ptr', 'ptr'],
      returns: 'i32',
    },
    GetLastError: { args: [], returns: 'u32' },
    CloseHandle: { args: ['i64'], returns: 'i32' },
  }).symbols
  const handle = kernel.CreateFileW(
    ptr(Buffer.from(`\\\\?\\${folder}\0`, 'utf16le')),
    0x80, // FILE_READ_ATTRIBUTES
    7, // FILE_SHARE_READ, WRITE and DELETE
    null,
    3, // OPEN_EXISTING
    0x02000000, // FILE_FLAG_BACKUP_SEMANTICS, which opens a folder
    null,
  )
  if (handle === -1n) {
    logger.warn('journal', 'open_failed', { error: kernel.GetLastError() })
    return null
  }
  const output = Buffer.alloc(READ_BYTES)
  const returned = Buffer.alloc(4)
  const ioctl = (code: number, input: Buffer | null): number | null => {
    const ok = kernel.DeviceIoControl(
      handle,
      code,
      input ? ptr(input) : null,
      input?.length ?? 0,
      ptr(output),
      output.length,
      ptr(returned),
      null,
    )
    return ok ? returned.readUInt32LE(0) : null
  }
  return {
    close: () => void kernel.CloseHandle(handle),
    query() {
      if (ioctl(QUERY, null) === null) return { error: kernel.GetLastError() }
      // USN_JOURNAL_DATA_V2: the id, the first USN, the next USN.
      return {
        id: output.readBigUInt64LE(0),
        first: output.readBigInt64LE(8),
        next: output.readBigInt64LE(16),
      }
    },
    read(id, start) {
      // READ_USN_JOURNAL_DATA_V1: every reason, answered at once, records V2 to V3.
      const input = Buffer.alloc(48)
      input.writeBigInt64LE(start, 0)
      input.writeUInt32LE(0xffffffff, 8)
      input.writeBigUInt64LE(id, 32)
      input.writeUInt16LE(2, 40)
      input.writeUInt16LE(3, 42)
      const bytes = ioctl(READ, input)
      if (bytes === null) return { error: kernel.GetLastError() }
      return {
        next: output.readBigInt64LE(0),
        records: Buffer.from(output.subarray(8, bytes)),
      }
    },
  }
}
