import { afterEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderItem } from '@siastorage/core/types'
import { MockSdk } from '@siastorage/sdk-mock'
import {
  arrivals,
  checkMany,
  hashOf,
  library,
  libraryState,
  type Op,
  receive,
  type Scenario,
  world,
} from './testing/randomPass'
import { byPath } from './missedChanges'
import { Callback, type CloudEvent } from './cloudFiles'
import { checkProvider, deliveries } from './testing/randomProvider'

/*
 * The missed-changes pass against a real core library (`testing/randomPass.ts`):
 * a short run of random seeds for each of its three checks (the
 * library matches the folder, it still does where a start stopped part way
 * and started again, and it ends the same whichever point of the pass
 * another device's changes arrive at), and of the provider itself
 * (`testing/randomProvider.ts`), and one test for each behaviour the pass is known to
 * give where the journal's lack of names and bytes leaves a choice.
 * `bun run --cwd apps/desktop test:random <count> <from> [crash | orders |
 * provider] [counter]` runs a long one.
 */

/** A hundred seeds take a few seconds, longer on a loaded machine than bun's 5 second default. */
const SEEDS_MS = 60_000

describe('the missed-changes pass over random sequences', () => {
  it(
    'leaves the library as the folder, seeds 1 to 100',
    async () => {
      const failed = await checkMany(100, 1)
      expect(failed.map((f) => f.seed)).toEqual([])
    },
    SEEDS_MS,
  )

  it(
    'leaves the library as the folder where it stopped part way and started again, seeds 1 to 100',
    async () => {
      const failed = await checkMany(100, 1, { crash: true })
      expect(failed.map((f) => f.seed)).toEqual([])
    },
    SEEDS_MS,
  )

  it(
    "ends the library the same wherever another device's changes arrive, seeds 1 to 100",
    async () => {
      const failed = await checkMany(100, 1, { orders: true })
      expect(failed.map((f) => f.seed)).toEqual([])
    },
    SEEDS_MS,
  )

  it(
    'leaves the folder as the person left it and the library as the folder, with the provider itself running and stopped, seeds 1 to 10',
    async () => {
      const failed: number[] = []
      for (let seed = 1; seed <= 10; seed++) {
        if ((await checkProvider(seed)).fails.length > 0) failed.push(seed)
      }
      expect(failed).toEqual([])
    },
    SEEDS_MS,
  )

  it(
    "trashes a single file on the run's other device under the name it had, seeds 1 to 20",
    async () => {
      let published: Record<string, unknown>[] = []
      const inject = MockSdk.prototype.injectObject
      const spy = spyOn(MockSdk.prototype, 'injectObject').mockImplementation(function (
        this: MockSdk,
        ...args: Parameters<MockSdk['injectObject']>
      ) {
        published.push((args[0] as { metadata: Record<string, unknown> }).metadata)
        return inject.apply(this, args)
      })
      const wrong: string[] = []
      let files = 0
      try {
        for (let seed = 1; seed <= 20; seed++) {
          published = []
          const { steps } = await checkProvider(seed)
          const targets = steps.flatMap((s) => s.match(/^another device trashes (.*)$/)?.[1] ?? [])
          // Each trash publishes its versions with one time, a trash before it an earlier one.
          const trashes = new Map<unknown, Record<string, unknown>[]>()
          for (const m of published.filter((m) => m.trashedAt)) {
            trashes.set(m.trashedAt, [...(trashes.get(m.trashedAt) ?? []), m])
          }
          for (const [i, versions] of [...trashes.values()].entries()) {
            if (versions.some((m) => m.trashedFolder)) continue
            files++
            const name = targets[i]?.slice(targets[i].lastIndexOf('/') + 1)
            for (const m of versions) {
              if (m.name !== name) wrong.push(`seed ${seed}: ${m.name} for ${targets[i]}`)
            }
          }
        }
      } finally {
        spy.mockRestore()
      }
      expect(files).toBeGreaterThan(0)
      expect(wrong).toEqual([])
    },
    SEEDS_MS,
  )

  it("hands the provider Windows' word that it lost a callback before the paths the watch reports, as the provider's loop does", () => {
    const event = (path: string): CloudEvent => ({
      type: Callback.renamed,
      transferKey: 0n,
      requestKey: 0n,
      offset: 0,
      length: 0,
      identity: 'a\nv1',
      path,
    })
    const [a, b] = [event('a.txt'), event('b.txt')]

    expect(deliveries([a, b], ['a.txt', 'b.txt', 'a.txt'], 0)).toEqual([
      { callback: b },
      'dropped',
      { examine: 'a.txt' },
      { examine: 'b.txt' },
    ])
    expect(deliveries([a], ['a.txt'], -1)).toEqual([{ callback: a }, { examine: 'a.txt' }])
  })
})

const T = 1_800_000_100_000
const dirs: string[] = []
afterEach(() => {
  setSystemTime()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Runs `ops` over a folder of `start` while the provider is not running, then starts it. */
async function closed(
  start: Scenario['start'],
  ops: Op[],
  opts: {
    born?: 'pairs'
    before?: (
      w: Awaited<ReturnType<typeof world>>,
      lib: Awaited<ReturnType<typeof library>>,
    ) => Promise<void>
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'missed-known-'))
  dirs.push(dir)
  const lib = await library(dir)
  const w = await world(lib, start, opts)
  for (const op of ops) w.apply(op)
  await opts.before?.(w, lib)
  await w.runPass()
  const state = await lib.db.getAllAsync<{ line: string }>(
    `SELECT CASE WHEN f.trashedAt IS NULL THEN coalesce(d.path || '/', '') || f.name || CASE f.current WHEN 1 THEN '' ELSE ' (past)' END
       ELSE 'trash ' || coalesce(nullif(f.trashedFrom, '') || '/', '') || f.name || ' at ' || f.trashedAt || coalesce(' with ' || f.trashedFolder, '') END
       || ' ' || substr(f.hash, 8, 6) AS line
     FROM files f LEFT JOIN directories d ON d.id = f.directoryId
     WHERE f.kind = 'file' AND f.deletedAt IS NULL ORDER BY line`,
  )
  return { lines: state.map((s) => s.line).sort(), lib, w }
}
const short = (text: string, length = 6) =>
  new Bun.CryptoHasher('sha256').update(text).digest('hex').slice(0, length)

describe('what the missed-changes pass gives where the journal leaves a choice', () => {
  it('trashes a file renamed and then deleted while closed under its old name', async () => {
    const { lines } = await closed(
      [{ rel: 'a.txt', text: 'A' }],
      [
        { kind: 'move', from: 'a.txt', to: 'b.txt', at: T },
        { kind: 'delete', rel: 'b.txt', at: T + 1000 },
      ],
    )
    expect(lines).toEqual([`trash a.txt at ${T + 1000} ${short('A')}`])
  })

  it('takes a file deleted and another made at its name as a save, keeping the old bytes as a past version', async () => {
    const { lines } = await closed(
      [{ rel: 'a.txt', text: 'A' }],
      [
        { kind: 'delete', rel: 'a.txt', at: T },
        { kind: 'create', rel: 'a.txt', text: 'new', at: T + 60_000 },
      ],
    )
    expect(lines).toEqual([`a.txt ${short('new')}`, `a.txt (past) ${short('A')}`].sort())
  })

  it('never sends a file made and deleted while closed', async () => {
    const { lines } = await closed(
      [{ rel: 'a.txt', text: 'A' }],
      [
        { kind: 'create', rel: 'n.txt', text: 'N', at: T },
        { kind: 'delete', rel: 'n.txt', at: T + 1000 },
      ],
    )
    expect(lines).toEqual([`a.txt ${short('A')}`])
  })

  it("trashes a file deleted on its own and then its folder as one entry at the folder's time", async () => {
    const { lines } = await closed(
      [{ rel: 'F' }, { rel: 'F/a.txt', text: 'A' }, { rel: 'F/b.txt', text: 'B' }],
      [
        { kind: 'delete', rel: 'F/a.txt', at: T },
        { kind: 'delete', rel: 'F', at: T + 600_000 },
      ],
    )
    expect(lines).toEqual([
      `trash F/a.txt at ${T + 600_000} with F ${short('A')}`,
      `trash F/b.txt at ${T + 600_000} with F ${short('B')}`,
    ])
  })

  it('trashes a file moved into a folder that is then deleted as an entry of its own', async () => {
    const { lines } = await closed(
      [{ rel: 'F' }, { rel: 'F/b.txt', text: 'B' }, { rel: 'a.txt', text: 'A' }],
      [
        { kind: 'move', from: 'a.txt', to: 'F/a.txt', at: T },
        { kind: 'recycle', rel: 'F', slot: 'R1', at: T + 1000 },
      ],
    )
    expect(lines).toEqual([
      `trash F/b.txt at ${T + 1000} with F ${short('B')}`,
      `trash a.txt at ${T + 1000} ${short('A')}`,
    ])
  })

  it('takes a save by replacement and a rename as a new file where another file shares the creation time', async () => {
    const { lines } = await closed(
      [
        { rel: 'a.txt', text: 'A' },
        { rel: 'b.txt', text: 'B' },
      ],
      [
        { kind: 'swapSave', rel: 'a.txt', text: 'saved', at: T },
        { kind: 'move', from: 'a.txt', to: 'c.txt', at: T + 60_000 },
        { kind: 'delete', rel: 'b.txt', at: T + 70_000 },
      ],
      { born: 'pairs' },
    )
    expect(lines).toEqual([
      `c.txt ${short('saved')}`,
      `trash a.txt at ${T + 3} ${short('A')}`,
      `trash b.txt at ${T + 70_000} ${short('B')}`,
    ])
  })

  it("keeps an edit made here a live file at this PC's path where another device renamed or trashed the file later", async () => {
    for (const peer of ['rename', 'trash'] as const) {
      const { lines } = await closed(
        [{ rel: 'a.txt', text: 'A' }],
        [{ kind: 'edit', rel: 'a.txt', text: 'edited', at: T }],
        {
          // Another device's change after the edit, as sync-down leaves the library.
          before: async (_w, lib) => {
            const [a] = await lib.app.files.getVersionHistory('a.txt', null)
            setSystemTime(new Date(T + 60_000))
            if (peer === 'rename') await lib.app.files.renameFile(a.id, 'peer.txt')
            else await lib.app.files.trashFile(a.id)
            setSystemTime()
          },
        },
      )
      expect({ peer, lines }).toEqual({
        peer,
        lines:
          peer === 'rename'
            ? [`a.txt ${short('edited')}`, `peer.txt ${short('A')}`]
            : [`a.txt ${short('edited')}`, `trash a.txt at ${T + 60_000} ${short('A')}`],
      })
    }
  })

  it('settles bytes whose send was answered before the provider stopped by the path, time and size saved with them, when the file changes again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'missed-known-'))
    dirs.push(dir)
    const lib = await library(dir)
    const w = await world(lib, [{ rel: 'a.txt', text: 'A' }])
    w.apply({ kind: 'create', rel: 'n.txt', text: 'one', at: T })
    // Stopped once the library has the bytes, before the row is written.
    await w.runPass(2).catch(() => {})
    expect(w.agreed.savedPut()?.path).toBe('n.txt')
    w.apply({ kind: 'move', from: 'n.txt', to: 'm.txt', at: T + 60_000 })
    w.apply({ kind: 'edit', rel: 'm.txt', text: 'two', at: T + 70_000 })
    await w.runPass()

    expect((await libraryState(lib)).map((s) => `${s.path} ${s.hash.slice(7, 13)}`).sort()).toEqual(
      [`a.txt ${short('A')}`, `m.txt ${short('two')}`],
    )
  })

  it('takes a file saved by replacement before its delete was sent, or after it was put back, as a new file once put back, leaving the original in the trash', async () => {
    for (const savedFirst of [true, false]) {
      const dir = mkdtempSync(join(tmpdir(), 'missed-known-'))
      dirs.push(dir)
      const lib = await library(dir)
      const w = await world(lib, [{ rel: 'a.txt', text: 'A' }])
      const save = { kind: 'swapSave', rel: 'a.txt', text: 'saved' } as const
      if (savedFirst) w.apply({ ...save, at: T - 60_000 })
      // Deleted to the Recycle Bin and sent at an earlier start.
      w.apply({ kind: 'recycle', rel: 'a.txt', slot: 'R1', at: T })
      await w.runPass()
      w.apply({ kind: 'restore', slot: 'R1', rel: 'a.txt', at: T + 60_000 })
      if (!savedFirst) w.apply({ ...save, at: T + 70_000 })
      await w.runPass()

      const state = await libraryState(lib)
      const lines = state.map((s) => `${s.trashed ? 'trash ' : ''}${s.path} ${s.hash.slice(7, 13)}`)
      expect({ savedFirst, lines: lines.sort() }).toEqual({
        savedFirst,
        lines: [`a.txt ${short('saved')}`, `trash a.txt ${short('A')}`],
      })
      expect(new Set(state.map((s) => s.stackId)).size).toBe(2)
    }
  })

  it("moves another device's later version with a file put back from the Recycle Bin, moved into a folder and that folder renamed while closed, where the version was saved between the two moves", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'missed-known-'))
    dirs.push(dir)
    const lib = await library(dir)
    const w = await world(lib, [{ rel: 'D' }, { rel: 'a.txt', text: 'A' }])
    // Deleted to the Recycle Bin and sent at an earlier start.
    w.apply({ kind: 'recycle', rel: 'a.txt', slot: 'R1', at: T })
    await w.runPass()
    w.apply({ kind: 'restore', slot: 'R1', rel: 'a.txt', at: T + 60_000 })
    w.apply({ kind: 'move', from: 'a.txt', to: 'D/a.txt', at: T + 70_000 })
    w.apply({ kind: 'move', from: 'D', to: 'E', at: T + 200_000 })
    await receive(lib, [
      { id: 'peer:1', name: 'a.txt', directory: '', hash: hashOf('peer'), updatedAt: T + 100_000 },
    ])
    await w.runPass()

    const state = await lib.db.getAllAsync<{ line: string }>(
      `SELECT coalesce(d.path || '/', '') || f.name || CASE f.current WHEN 1 THEN '' ELSE ' (past)' END
         || ' ' || substr(f.hash, 8, 6) AS line
       FROM files f LEFT JOIN directories d ON d.id = f.directoryId
       WHERE f.kind = 'file' AND f.deletedAt IS NULL AND f.trashedAt IS NULL`,
    )
    expect(state.map((s) => s.line).sort()).toEqual([
      `E/a.txt (past) ${short('A')}`,
      `E/a.txt ${short('peer')}`,
    ])
  })

  it('keeps the history of a file saved by replacement with a backup on the backup, and takes the saved file as new', async () => {
    const { lines } = await closed(
      [{ rel: 'a.txt', text: 'A' }],
      [
        { kind: 'create', rel: 'a.tmp', text: 'saved', at: T },
        { kind: 'move', from: 'a.txt', to: 'a.bak', at: T + 1 },
        { kind: 'move', from: 'a.tmp', to: 'a.txt', at: T + 2 },
      ],
    )
    expect(lines).toEqual([`a.bak ${short('A')}`, `a.txt ${short('saved')}`])
  })

  it('trashes a folder deleted and made again at its name with its files as one entry, and takes the files of the new one as new', async () => {
    const { lines, lib } = await closed(
      [{ rel: 'F' }, { rel: 'F/a.txt', text: 'A' }, { rel: 'F/b.txt', text: 'B' }],
      [
        { kind: 'delete', rel: 'F', at: T },
        { kind: 'mkdir', rel: 'F', at: T + 1000 },
        { kind: 'create', rel: 'F/a.txt', text: 'A', at: T + 2000 },
      ],
    )
    expect(lines).toEqual([
      `F/a.txt ${short('A')}`,
      `trash F/a.txt at ${T} with F ${short('A')}`,
      `trash F/b.txt at ${T} with F ${short('B')}`,
    ])
    const stacks = await libraryState(lib)
    expect(new Set(stacks.map((s) => s.stackId)).size).toBe(3)
  })

  it("keeps a file where the running app's restore put it when the rename after it was refused, since the move the next start sends is older than the restore", async () => {
    const { lines } = await closed(
      [{ rel: 'a.txt', text: 'A' }],
      // Put back from the Recycle Bin at another name, as the journal shows it.
      [{ kind: 'move', from: 'a.txt', to: 'b.txt', at: T }],
      {
        // The running app's first call, the restore, made just after it, and
        // its second, the rename, refused.
        before: async (w, lib) => {
          const a = byPath(await w.list()).get('a.txt') as ProviderItem
          setSystemTime(new Date(T - 60_000))
          await lib.app.provider.trash(a.id)
          setSystemTime(new Date(T + 5))
          await lib.app.provider.restore(a.id, a.contentVersion)
          setSystemTime()
        },
      },
    )
    expect(lines).toEqual([`a.txt ${short('A')}`])
  })

  it("follows the order they arrive in where a change here and another device's change to the same file have the same millisecond", async () => {
    const { states } = await arrivals({
      start: [{ rel: 'a.txt', text: 'A' }],
      outside: {},
      ops: [{ kind: 'move', from: 'a.txt', to: 'b.txt', at: T }],
      peers: [{ kind: 'trash', file: 'a.txt', text: '', at: T }],
    })
    const a = short('A', 8)
    // Before the batch, between the batch and its puts, and after the puts.
    expect(states).toEqual([[`live b.txt 1 ${a}`], [`trash ${a}`], [`trash ${a}`]])
  })
})
