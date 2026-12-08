/**
 * Steps the File Explorer scenarios share: a laptop's files reaching the PC's
 * folder, what the PC's daemon records File Explorer holding, and a check
 * that the PC sent nothing back after following the laptop's changes.
 */
import type { WindowsDevice } from '../../src/devices/windows'
import type { ScenarioContext } from '../../src/scenario'

/** The devices of a scenario with a PC in the Windows VM and a laptop beside it. */
type PcAndLaptop = ScenarioContext<{ pc: 'windows'; laptop: 'cli' }>

/**
 * The laptop adds `count` files of `size` bytes, both converge, and the PC's
 * File Explorer folder lists every one of them. Returns the files, in the
 * order the laptop added them.
 */
export async function laptopFilesInExplorer(
  ctx: Pick<PcAndLaptop, 'devices' | 'seed' | 'converge' | 'step' | 'waitFor'>,
  count: number,
  size: number,
  opts: { convergeTimeoutMs?: number; listTimeoutMs?: number } = {},
): Promise<Array<{ id: string; name: string; path: string }>> {
  const one = count === 1
  const files = await ctx.step(one ? 'laptop adds a file' : `laptop adds ${count} files`, () =>
    ctx.seed('laptop', { count, size }),
  )
  await ctx.step('both converge', () =>
    ctx.converge(undefined, opts.convergeTimeoutMs ? { timeoutMs: opts.convergeTimeoutMs } : {}),
  )
  await ctx.step(`the ${one ? 'file appears' : 'files appear'} in the File Explorer folder`, () =>
    ctx.waitFor(
      one ? 'the folder to list it' : 'the folder to list them',
      async () => {
        const names = await ctx.devices.pc.explorerList()
        return files.every((f) => names.includes(f.name))
      },
      { timeoutMs: opts.listTimeoutMs ?? 60_000, intervalMs: 500 },
    ),
  )
  return files
}

/** A row of `mount_copies`, a file File Explorer holds bytes of, with its version's name. */
type ExplorerCopy = {
  /** The id File Explorer names the file by. */
  stackId: string
  /** The version whose bytes it holds. */
  fileId: string
  /** That version's name, or null when the PC has no such version. */
  name: string | null
  bytes: number
  /**
   * False while File Explorer holds only ranges of the file, or was handed
   * the whole file and has not listed it yet.
   */
  whole: boolean
  usedAt: number
}

/** What the PC's daemon records File Explorer holding, ordered by name. */
export async function explorerCopies(pc: WindowsDevice): Promise<ExplorerCopy[]> {
  const rows = await pc.sql<Omit<ExplorerCopy, 'whole'> & { whole: number }>(
    `SELECT m.stackId AS stackId, m.fileId AS fileId, f.name AS name, m.bytes AS bytes,
            m.whole AS whole, m.usedAt AS usedAt
     FROM mount_copies m LEFT JOIN files f ON f.id = m.fileId
     ORDER BY f.name, m.stackId`,
  )
  return rows.map((r) => ({ ...r, whole: r.whole === 1 }))
}

/** A file as the laptop left it: its name, its folder or null at the root, and its trash state. */
type LaptopFile = { id: string; name: string; dir: string | null; trashed: boolean }

/**
 * Checks that the PC sent the laptop nothing back for the changes its
 * provider made in the folder to follow the laptop's. The laptop has to hold
 * each of `files` as its one current version, with the name, folder and
 * trash state the laptop gave it, and no other file or version. A save the
 * PC sent back shows as a second version, and a rename, move or trash it sent
 * back as another name, folder or trash state.
 */
export async function laptopKeepsItsChanges(
  ctx: Pick<PcAndLaptop, 'devices' | 'converge' | 'step' | 'checkEqual'>,
  files: LaptopFile[],
): Promise<void> {
  // Time for the PC to send anything its own changes to the folder set off.
  await Bun.sleep(5000)
  await ctx.step('both converge', () => ctx.converge())
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)
  ctx.checkEqual(
    'the laptop holds each file once, with the name, folder and trash state it gave it',
    (await ctx.devices.laptop.library())
      .map((f) => ({ id: f.id, name: f.name, dir: f.dir, trashed: f.trashed, current: f.current }))
      .sort(byId),
    files
      .map((f) => ({ id: f.id, name: f.name, dir: f.dir, trashed: f.trashed, current: true }))
      .sort(byId),
  )
}
