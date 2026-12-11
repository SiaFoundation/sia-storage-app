import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

/** Longer than the provider's two second hold, after which a rename is the user's own. */
const APART_MS = 3_000

export default defineScenario({
  name: 'a file a program saves by replacing it and that is then renamed, while the app is closed, reaches the laptop as the same file renamed with the new bytes',
  description:
    "The laptop adds a file, which the PC's File Explorer folder lists and opens. The app on the PC is quit. In File Explorer a program saves the file the way Word does: the original is renamed aside, the new bytes are written to a file of their own, that file takes the original's name, and the original is deleted. Three seconds later the file is renamed. When the app opens again, the laptop has the same file, by its id, under the new name with the new bytes as its current version, and nothing in the trash.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 15 * 60_000,
  async run(ctx) {
    const { devices, converge, step, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const [file] = await laptopFilesInExplorer(ctx, 1, 16 * 1024)
    await step('the PC opens the file', () => pc.explorerRead(file.name))
    await step('quit the app on the PC', () => pc.stop())
    const saved = new TextEncoder().encode('saved while the app was closed')
    await step('save by replacing the file, then rename it', async () => {
      await pc.explorerRename(file.name, `${file.name}.bak`)
      await pc.explorerWrite(`${file.name}.new`, saved)
      await pc.explorerRename(`${file.name}.new`, file.name)
      await pc.explorerRemove(`${file.name}.bak`)
      await Bun.sleep(APART_MS)
      await pc.explorerRename(file.name, 'renamed.bin')
    })
    await step('open the app again', () => pc.start())
    await step('the laptop has renamed.bin', () =>
      waitFor(
        'renamed.bin',
        async () => (await laptop.library()).some((f) => f.name === 'renamed.bin' && !f.trashed),
        { timeoutMs: 180_000, intervalMs: 1000 },
      ),
    )
    await step('both converge', () => converge(undefined, { timeoutMs: 180_000 }))
    const files = await laptop.library()
    const renamed = files.filter((f) => f.name === 'renamed.bin' && !f.trashed)
    checkEqual(
      'renamed.bin is the file the laptop added',
      renamed.map((f) => f.id).includes(file.id),
      true,
    )
    checkEqual('nothing is in the trash', files.filter((f) => f.trashed).length, 0)
    checkEqual(
      'its current version has the saved bytes',
      renamed.find((f) => f.current)?.size,
      saved.length,
    )
    checkEqual('the PC lists only renamed.bin', await pc.explorerList(), ['renamed.bin'])
  },
})
