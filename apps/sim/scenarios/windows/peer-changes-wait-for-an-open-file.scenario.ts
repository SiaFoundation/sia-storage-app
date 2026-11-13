import { readFileSync } from 'node:fs'
import { sha256 } from '../../src/integrity'
import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer, laptopKeepsItsChanges } from './folder'

export default defineScenario({
  name: "a delete and a rename a laptop makes of files a program on the PC holds open reach the PC's File Explorer folder when the program closes them",
  description:
    "The laptop adds three files, and a program on the PC opens two of them without letting anyone rename or delete them. On the laptop the first is trashed, the second is renamed and the third is renamed too. The PC's folder takes the third file's new name at once, and keeps the two open files as they were, since Windows refuses to delete or rename them. When the program closes them the first goes and the second takes its new name, still holding its bytes, and the laptop holds each file once, as the laptop left it.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 8 * 60_000,
  async run(ctx) {
    const { devices, converge, step, check, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const [trashed, renamed, free] = await laptopFilesInExplorer(ctx, 3, 64 * 1024)
    await step('a program on the PC opens the first two and holds them open', async () => {
      await pc.holdOpen(trashed.name)
      await pc.holdOpen(renamed.name)
    })

    try {
      await step('the laptop trashes the first and renames the other two', async () => {
        await laptop.call('files.trashFile', trashed.id)
        await laptop.call('files.renameFile', renamed.id, 'renamed.bin')
        await laptop.call('files.renameFile', free.id, 'free.bin')
      })
      await step('both converge', () => converge())
      await step('the file nothing holds open takes its new name', () =>
        waitFor(
          'free.bin to be listed',
          async () => (await pc.explorerList()).includes('free.bin'),
          {
            timeoutMs: 60_000,
            intervalMs: 500,
          },
        ),
      )
      // Time for the provider to have tried the other two as well.
      await Bun.sleep(5000)
      checkEqual(
        'the two open files are where they were',
        (await pc.explorerList()).sort(),
        ['free.bin', renamed.name, trashed.name].sort(),
      )
    } finally {
      await step('the program closes both files', async () => {
        await pc.release(trashed.name)
        await pc.release(renamed.name)
      })
    }
    await step("the PC's folder catches up", () =>
      waitFor(
        'the trashed file gone and the renamed one under its new name',
        async () => (await pc.explorerList()).sort().join() === 'free.bin,renamed.bin',
        { timeoutMs: 60_000, intervalMs: 500 },
      ),
    )
    check(
      'the renamed file still holds its bytes',
      !(await pc.explorerState('renamed.bin')).cloudOnly,
    )
    checkEqual(
      'the renamed file opens with the bytes it had',
      sha256(await pc.explorerRead('renamed.bin')),
      sha256(readFileSync(renamed.path)),
    )

    await laptopKeepsItsChanges(ctx, [
      { id: trashed.id, name: trashed.name, dir: null, trashed: true },
      { id: renamed.id, name: 'renamed.bin', dir: null, trashed: false },
      { id: free.id, name: 'free.bin', dir: null, trashed: false },
    ])
  },
})
