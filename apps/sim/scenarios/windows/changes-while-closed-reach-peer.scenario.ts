import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

/** How far the time NTFS recorded a change may be from the VM's clock read just before it. */
const SLACK_MS = 2_000

export default defineScenario({
  name: "a rename, a move, deletes and a new folder made in the PC's File Explorer folder while the app is closed reach the laptop when it opens",
  description:
    "The laptop adds four files, which the PC's File Explorer folder lists, and the PC opens one, so its bytes are on the PC. The app on the PC is quit. In File Explorer one file is renamed, one is moved into a folder made there, the opened one is deleted to the Recycle Bin and one is deleted outright, as Windows deletes a file with no bytes on the PC even when it is sent to the Recycle Bin, and a new folder is made with two new files in it. When the app opens again, the laptop ends with the new name, the file in the new folder, the other two in the trash and the two new files, and the PC's folder still shows what was done there. Each change is stamped with the time it was made in File Explorer, as recorded by the volume's change journal, not when the app opened, and each new file in the new folder is sent once.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 10 * 60_000,
  async run(ctx) {
    const { devices, converge, step, check, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const [renamed, moved, recycled, removed] = await laptopFilesInExplorer(ctx, 4, 32 * 1024)

    await step('the PC opens the file it will send to the Recycle Bin', () =>
      pc.explorerRead(recycled.name),
    )
    await step('quit the app on the PC', () => pc.stop())
    const made: Record<string, number> = {}
    await step('change the folder in File Explorer while the app is closed', async () => {
      made.renamed = await pc.clock()
      await pc.explorerRename(renamed.name, 'renamed.bin')
      await pc.explorerWrite('sorted/made-while-closed.txt', new TextEncoder().encode('new'))
      made.moved = await pc.clock()
      await pc.explorerRename(moved.name, `sorted/${moved.name}`)
      made.recycled = await pc.clock()
      await pc.explorerRecycle(recycled.name)
      made.removed = await pc.clock()
      await pc.explorerRemove(removed.name)
      made.one = await pc.clock()
      await pc.explorerWrite('fresh/one.txt', new TextEncoder().encode('one'))
      made.two = await pc.clock()
      await pc.explorerWrite('fresh/two.txt', new TextEncoder().encode('two'))
      made.done = await pc.clock()
    })
    // Long enough that a change stamped when the app opened is told apart.
    await Bun.sleep(5_000)
    await step('open the app again', () => pc.start())

    const laptopFiles = async () => new Map((await laptop.library()).map((f) => [f.id, f]))
    await step('the laptop sees each change', () =>
      waitFor(
        'the rename, the move and both deletes on the laptop',
        async () => {
          const files = await laptopFiles()
          return (
            files.get(renamed.id)?.name === 'renamed.bin' &&
            files.get(moved.id)?.dir === 'sorted' &&
            files.get(recycled.id)?.trashed === true &&
            files.get(removed.id)?.trashed === true &&
            [...files.values()].filter((f) => f.dir === 'fresh').length === 2
          )
        },
        { timeoutMs: 180_000, intervalMs: 1000 },
      ),
    )
    await step('both converge', () => converge(undefined, { timeoutMs: 180_000 }))
    const files = await laptopFiles()
    checkEqual('the laptop shows the new name', files.get(renamed.id)?.name, 'renamed.bin')
    checkEqual('the laptop shows the file in the new folder', files.get(moved.id)?.dir, 'sorted')
    checkEqual(
      'the laptop shows both deleted files in the trash',
      [files.get(recycled.id)?.trashed, files.get(removed.id)?.trashed],
      [true, true],
    )
    checkEqual(
      "the PC's folder keeps the rename and the move, and neither deleted file came back",
      [...(await pc.explorerList())].sort(),
      ['fresh', 'renamed.bin', 'sorted'],
    )
    checkEqual(
      'the laptop has the two files made in the new folder',
      [...files.values()]
        .filter((f) => f.dir === 'fresh')
        .map((f) => f.name)
        .sort(),
      ['one.txt', 'two.txt'],
    )
    checkEqual(
      "the PC's new folder holds the moved file and the file made there",
      [...(await pc.explorerList('sorted'))].sort(),
      ['made-while-closed.txt', moved.name].sort(),
    )

    const stamp = async (id: string, column: 'updatedAt' | 'trashedAt') =>
      (
        await pc.sql<{ at: number }>(
          `SELECT ${column} AS at FROM files WHERE id = ? AND kind = 'file'`,
          id,
        )
      )[0]?.at ?? 0
    const whenMade = async (label: string, at: number, from: number, to: number) =>
      check(
        label,
        at >= from - SLACK_MS && at <= to + SLACK_MS,
        `stamped ${at}, made between ${from} and ${to} on the VM's clock`,
      )
    await whenMade(
      'the rename is stamped with when it was made',
      await stamp(renamed.id, 'updatedAt'),
      made.renamed,
      made.moved,
    )
    await whenMade(
      'the move is stamped with when it was made',
      await stamp(moved.id, 'updatedAt'),
      made.moved,
      made.recycled,
    )
    await whenMade(
      'the delete to the Recycle Bin is stamped with when it was made',
      await stamp(recycled.id, 'trashedAt'),
      made.recycled,
      made.removed,
    )
    await whenMade(
      'the outright delete is stamped with when it was made',
      await stamp(removed.id, 'trashedAt'),
      made.removed,
      made.one,
    )
    // One version each: a file sent as made now and again with its time
    // would have two.
    const versions = (name: string) =>
      pc.sql<{ at: number }>(
        `SELECT f.updatedAt AS at FROM files f JOIN directories d ON d.id = f.directoryId
         WHERE d.path = 'fresh' AND f.name = ? AND f.kind = 'file' AND f.deletedAt IS NULL`,
        name,
      )
    const [one, two] = [await versions('one.txt'), await versions('two.txt')]
    checkEqual('each file made in the new folder is sent once', [one.length, two.length], [1, 1])
    await whenMade(
      'the first file in the new folder is stamped with when it was made',
      one[0]?.at ?? 0,
      made.one,
      made.two,
    )
    await whenMade(
      'the second file in the new folder is stamped with when it was made',
      two[0]?.at ?? 0,
      made.two,
      made.done,
    )
  },
})
