import { describe, expect, it } from 'bun:test'
import recorded from './fixtures/journal-while-closed.json'
import {
  addTimes,
  type ChangeTimes,
  type JournalState,
  parseRecords,
  readSince,
  type ChangeJournal,
} from './journal'

/*
 * The reader against a volume stood in for, which hands back the records
 * NTFS wrote on the sim's Windows VM while the app was closed, encoded as the
 * read call returns them.
 */

const REASONS: Record<string, number> = {
  DATA_OVERWRITE: 0x1,
  DATA_EXTEND: 0x2,
  DATA_TRUNCATION: 0x4,
  FILE_CREATE: 0x100,
  FILE_DELETE: 0x200,
  SECURITY_CHANGE: 0x800,
  RENAME_OLD_NAME: 0x1000,
  RENAME_NEW_NAME: 0x2000,
  REPARSE_POINT_CHANGE: 0x100000,
  CLOSE: 0x80000000,
}

const fileTime = (iso: string) => BigInt(Date.parse(iso)) * 10000n + 116444736000000000n

/** A record as the fixture holds it, split at its spaces. */
type Recorded = [usn: string, time: string, ref: string, parent: string, reasons: string]

/** One USN_RECORD_V3 with no name, as the unprivileged read returns it. */
function v3([usn, time, ref, parent, reasons]: Recorded, directory = false): Buffer {
  const b = Buffer.alloc(80)
  b.writeUInt32LE(80, 0)
  b.writeUInt16LE(3, 4)
  b.writeBigUInt64LE(BigInt(ref), 8)
  b.writeBigUInt64LE(BigInt(parent), 24)
  b.writeBigInt64LE(BigInt(usn), 40)
  b.writeBigInt64LE(fileTime(time), 48)
  b.writeUInt32LE(reasons.split('|').reduce((bits, name) => bits | REASONS[name], 0) >>> 0, 56)
  b.writeUInt32LE(directory ? 0x10 : 0x20, 68)
  b.writeUInt16LE(76, 74)
  return b
}

/** A volume whose journal holds the recorded records, and answers `state` and `failRead` as given. */
function volume(
  state: JournalState | { error: number } = {
    id: BigInt(recorded.journal.id),
    first: BigInt(recorded.journal.first),
    next: BigInt(recorded.journal.next),
  },
  failRead?: number,
  held: Recorded[] = recorded.records.map((r) => r.split(' ') as Recorded),
  folders: ReadonlySet<string> = new Set(),
): ChangeJournal {
  return {
    query: () => state,
    read: (_id, start) => {
      if (failRead) return { error: failRead }
      const records = held.filter(([usn]) => BigInt(usn) >= start)
      // Two records per read, to cover a journal read in several calls.
      const page = records.slice(0, 2)
      const next = records[2] ? BigInt(records[2][0]) : BigInt(recorded.journal.next)
      return { next, records: Buffer.concat(page.map((r) => v3(r, folders.has(r[2])))) }
    },
  }
}

const from = { journal: recorded.journal.id, usn: recorded.journal.from }
/** The sync root and the files and folders in the fixture. The Recycle Bin is 844424930277311. */
const refs = new Set(['3096224744004258', ...Object.values(recorded.files)])
const at = (iso: string) => Date.parse(iso)

describe('readSince', () => {
  it('finds when each file and folder was last renamed, written and deleted or sent away', async () => {
    const read = await readSince(volume(), from, refs)
    if ('gap' in read) throw new Error(read.gap)
    const f = recorded.files
    const root = '3096224744004258'
    const folder = f['new folder']
    const times = Object.fromEntries(Object.entries(f).map(([k, ref]) => [k, read.times.get(ref)]))
    expect(times).toEqual({
      renamed: { renamed: at('2026-12-09T22:01:50.039Z'), parent: root },
      moved: { renamed: at('2026-12-09T22:01:51.360Z'), parent: folder },
      deleted: { gone: at('2026-12-09T22:01:52.014Z'), parent: root },
      recycled: { gone: at('2026-12-09T22:01:53.395Z'), parent: root },
      // The Recycle Bin's Restore is a rename back into the folder.
      'recycled then put back': { renamed: at('2026-12-09T22:01:56.364Z'), parent: root },
      // Windows deletes outright a file with no bytes on the PC.
      'recycled with no bytes on the PC': { gone: at('2026-12-09T22:01:57.781Z'), parent: root },
      written: { written: at('2026-12-09T22:01:58.559Z'), parent: root },
      'created in a new folder': { written: at('2026-12-09T22:01:50.710Z'), parent: folder },
      'new folder': { written: at('2026-12-09T22:01:50.710Z'), parent: root },
    })
  })

  it('takes a file NTFS moved to its deleted files folder before deleting it as one gone then', async () => {
    const time = '2026-12-09T22:01:50.039Z'
    const deleted = '281474976710685'
    const held: Recorded[] = [
      ['1193413040', time, '11', '20', 'RENAME_OLD_NAME'],
      ['1193413048', time, '11', deleted, 'RENAME_NEW_NAME'],
      ['1193413056', time, '11', deleted, 'RENAME_NEW_NAME|FILE_DELETE|CLOSE'],
    ]
    const read = await readSince(
      volume(undefined, undefined, held, new Set(['20'])),
      from,
      new Set(['3096224744004258', '11', '20']),
    )
    if ('gap' in read) throw new Error(read.gap)
    expect(read.times.get('11')).toEqual({ gone: at(time), parent: '20' })
  })

  it("gives a write and a rename the time of the last record carrying each reason, at latest the close of the program's handle", async () => {
    const root = '3096224744004258'
    // NTFS repeats each reason on every record for the file until the close record.
    const held: Recorded[] = [
      ['1193413040', '2026-12-09T22:00:00.000Z', '11', root, 'DATA_EXTEND'],
      ['1193413120', '2026-12-09T22:00:30.000Z', '11', root, 'DATA_EXTEND|RENAME_NEW_NAME'],
      ['1193413200', '2026-12-09T22:01:00.000Z', '11', root, 'DATA_EXTEND|RENAME_NEW_NAME|CLOSE'],
    ]
    const read = await readSince(volume(undefined, undefined, held), from, new Set([root, '11']))
    if ('gap' in read) throw new Error(read.gap)
    expect(read.times.get('11')).toEqual({
      written: at('2026-12-09T22:01:00.000Z'),
      renamed: at('2026-12-09T22:01:00.000Z'),
      parent: root,
    })
  })

  it('keeps the times of the files and folders asked about, and of what is in the folder or made in it since', async () => {
    const read = await readSince(
      volume(),
      from,
      new Set(['3096224744004258', recorded.files.renamed]),
    )
    if ('gap' in read) throw new Error(read.gap)
    expect([...read.times.keys()]).toContain(recorded.files.renamed)
    // Made in the folder since, and a file made in it.
    expect([...read.times.keys()]).toContain(recorded.files['new folder'])
    expect([...read.times.keys()]).toContain(recorded.files['created in a new folder'])
  })

  it('keeps a file moved into a folder made since in that folder, where the folder goes to the Recycle Bin later', async () => {
    const root = '3096224744004258'
    const bin = '844424930277311'
    const held: Recorded[] = [
      ['1193413040', '2026-12-09T22:00:00.000Z', '30', root, 'FILE_CREATE|CLOSE'],
      ['1193413048', '2026-12-09T22:00:01.000Z', '11', '30', 'RENAME_NEW_NAME|CLOSE'],
      ['1193413056', '2026-12-09T22:05:00.000Z', '30', bin, 'RENAME_NEW_NAME|CLOSE'],
    ]
    const read = await readSince(
      volume(undefined, undefined, held, new Set(['30'])),
      from,
      new Set([root, '11']),
    )
    if ('gap' in read) throw new Error(read.gap)
    expect(read.times.get('11')).toEqual({ renamed: at('2026-12-09T22:00:01.000Z'), parent: '30' })
    expect(read.times.get('30')).toMatchObject({ gone: at('2026-12-09T22:05:00.000Z') })
  })

  it('takes a file moved into a folder that left the root before as gone at its own move', async () => {
    const root = '3096224744004258'
    const outside = '42'
    const held: Recorded[] = [
      ['1193413040', '2026-12-09T22:00:00.000Z', '30', outside, 'RENAME_NEW_NAME|CLOSE'],
      ['1193413048', '2026-12-09T22:00:05.000Z', '11', '30', 'RENAME_NEW_NAME|CLOSE'],
    ]
    const read = await readSince(
      volume(undefined, undefined, held, new Set(['30'])),
      from,
      new Set([root, '11', '30']),
    )
    if ('gap' in read) throw new Error(read.gap)
    expect(read.times.get('30')).toMatchObject({ gone: at('2026-12-09T22:00:00.000Z') })
    expect(read.times.get('11')).toEqual({ gone: at('2026-12-09T22:00:05.000Z') })
  })

  it('brings a file moved into a folder outside the root back with the folder, and takes a later delete of it at its own time', async () => {
    const root = '3096224744004258'
    const held: Recorded[] = [
      ['1193413040', '2026-12-09T22:00:00.000Z', '30', '42', 'RENAME_NEW_NAME|CLOSE'],
      ['1193413048', '2026-12-09T22:00:05.000Z', '11', '30', 'RENAME_NEW_NAME|CLOSE'],
      ['1193413056', '2026-12-09T22:00:10.000Z', '30', root, 'RENAME_NEW_NAME|CLOSE'],
      ['1193413064', '2026-12-09T22:00:15.000Z', '11', '30', 'FILE_DELETE|CLOSE'],
    ]
    const read = await readSince(
      volume(undefined, undefined, held, new Set(['30'])),
      from,
      new Set([root, '11', '30']),
    )
    if ('gap' in read) throw new Error(read.gap)
    expect(read.times.get('30')).toMatchObject({ renamed: at('2026-12-09T22:00:10.000Z') })
    expect(read.times.get('11')).toMatchObject({ gone: at('2026-12-09T22:00:15.000Z') })
  })

  it('takes a file moved into a subfolder of a folder that left the root before as renamed into that subfolder', async () => {
    const root = '3096224744004258'
    // Only the folder that moved leaves the tree, and its subfolder 31 has no record of its own.
    const held: Recorded[] = [
      ['1193413040', '2026-12-09T22:00:00.000Z', '30', '42', 'RENAME_NEW_NAME|CLOSE'],
      ['1193413048', '2026-12-09T22:00:05.000Z', '11', '31', 'RENAME_NEW_NAME|CLOSE'],
    ]
    const read = await readSince(
      volume(undefined, undefined, held, new Set(['30', '31'])),
      from,
      new Set([root, '11', '30', '31']),
    )
    if ('gap' in read) throw new Error(read.gap)
    expect(read.times.get('30')).toEqual({ gone: at('2026-12-09T22:00:00.000Z') })
    expect(read.times.get('11')).toEqual({ renamed: at('2026-12-09T22:00:05.000Z'), parent: '31' })
  })

  it('leaves out the records a read hands back from the end it is given on', async () => {
    const root = '3096224744004258'
    const held: Recorded[] = [
      ['1193413040', '2026-12-09T22:00:00.000Z', '11', root, 'RENAME_NEW_NAME|CLOSE'],
      ['1193413120', '2026-12-09T22:09:00.000Z', '11', root, 'RENAME_NEW_NAME|CLOSE'],
    ]
    const until = { journal: from.journal, usn: '1193413120' }
    const read = await readSince(
      volume(undefined, undefined, held),
      from,
      new Set([root, '11']),
      until,
    )
    if ('gap' in read) throw new Error(read.gap)
    expect(read.times.get('11')).toEqual({ renamed: at('2026-12-09T22:00:00.000Z'), parent: root })
  })

  it('answers a gap where no position was saved', async () => {
    expect(await readSince(volume(), null, refs)).toEqual({ gap: 'no-position' })
  })

  it('reads from a saved position of 0 where the journal id is unchanged', async () => {
    const root = '3096224744004258'
    const held: Recorded[] = [
      ['0', '2026-12-09T22:00:00.000Z', '11', root, 'RENAME_NEW_NAME|CLOSE'],
    ]
    const fresh = volume({ id: BigInt(from.journal), first: 0n, next: 80n }, undefined, held)
    const read = await readSince(fresh, { ...from, usn: '0' }, new Set([root, '11']))
    if ('gap' in read) throw new Error(read.gap)
    expect(read.times.get('11')).toEqual({ renamed: at('2026-12-09T22:00:00.000Z'), parent: root })
  })

  it('answers a gap where the journal dropped records past the position', async () => {
    const full = volume({
      id: BigInt(recorded.journal.id),
      first: BigInt(recorded.journal.from) + 1n,
      next: BigInt(recorded.journal.next),
    })
    expect(await readSince(full, from, refs)).toEqual({ gap: 'overflow' })
    // ERROR_JOURNAL_ENTRY_DELETED, for records dropped while it reads.
    expect(await readSince(volume(undefined, 1181), from, refs)).toEqual({
      gap: 'overflow',
    })
  })

  it('answers a gap where the journal was deleted, or made again with a new id', async () => {
    expect(await readSince(volume({ error: 1179 }), from, refs)).toEqual({ gap: 'deleted' })
    const remade = volume({ id: 7n, first: 0n, next: 4752n })
    expect(await readSince(remade, from, refs)).toEqual({ gap: 'recreated' })
  })
})

describe('addTimes', () => {
  it('keeps when a file left the folder for the Recycle Bin once the Bin is emptied', () => {
    const times = new Map<string, ChangeTimes>()
    const record = (time: number, parent: string, reasons: number) =>
      addTimes(times, { ref: '9', parent, time, reasons }, refs)
    record(1000, '3096224744004258', REASONS.RENAME_NEW_NAME)
    record(2000, '844424930277311', REASONS.RENAME_NEW_NAME)
    record(3000, '844424930277311', REASONS.FILE_DELETE)

    expect(times.get('9')).toEqual({ renamed: 1000, gone: 2000, parent: '3096224744004258' })
  })
})

describe('parseRecords', () => {
  it('reads a USN_RECORD_V2 as well as a V3', () => {
    const b = Buffer.alloc(64)
    b.writeUInt32LE(64, 0)
    b.writeUInt16LE(2, 4)
    b.writeBigUInt64LE(5348024557689384n, 8)
    b.writeBigUInt64LE(42n, 16)
    b.writeBigInt64LE(1193413040n, 24)
    b.writeBigInt64LE(fileTime('2026-12-09T22:01:50.039Z'), 32)
    b.writeUInt32LE(0x2000, 40)
    const c = v3([
      '1193413100',
      '2026-12-09T22:01:51.000Z',
      '5348024557689385',
      '42',
      'FILE_CREATE',
    ])
    // The high 64 bits of a V3 reference number, which a V2 record and `stat` leave out.
    c.fill(0xff, 16, 24)
    c.fill(0xff, 32, 40)

    expect(parseRecords(Buffer.concat([b, c]))).toEqual([
      {
        ref: '5348024557689384',
        parent: '42',
        usn: 1193413040n,
        time: at('2026-12-09T22:01:50.039Z'),
        reasons: 0x2000,
      },
      {
        ref: '5348024557689385',
        parent: '42',
        usn: 1193413100n,
        time: at('2026-12-09T22:01:51.000Z'),
        reasons: REASONS.FILE_CREATE,
      },
    ])
  })
})
