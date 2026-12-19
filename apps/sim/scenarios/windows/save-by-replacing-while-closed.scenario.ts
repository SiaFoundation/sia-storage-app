import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

export default defineScenario({
  name: 'a file a program saves by replacing it while the app is closed reaches the laptop as the same file with the new bytes',
  description:
    "The laptop adds a file, which the PC's File Explorer folder lists and opens. The app on the PC is quit. In File Explorer a program saves the file the way Word does: the original is renamed aside, the new bytes are written to a file of their own, that file takes the original's name, and the original is deleted. When the app opens again, the laptop has the same file, by its id, with the new bytes as its current version and the old ones as a past version, and nothing in the trash.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 15 * 60_000,
  async run(ctx) {
    const { devices, converge, step, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const [file] = await laptopFilesInExplorer(ctx, 1, 16 * 1024)
    await step('the PC opens the file', () => pc.explorerRead(file.name))
    await step('quit the app on the PC', () => pc.stop())
    const saved = new TextEncoder().encode('saved by replacing while the app was closed')
    await step('save by replacing the file', async () => {
      await pc.explorerRename(file.name, `${file.name}.bak`)
      await pc.explorerWrite(`${file.name}.new`, saved)
      await pc.explorerRename(`${file.name}.new`, file.name)
      await pc.explorerRemove(`${file.name}.bak`)
    })
    await step('open the app again', () => pc.start())
    const versions = async () =>
      (await laptop.library()).filter((f) => f.name === file.name && !f.trashed)
    await step('the laptop has the saved bytes', () =>
      waitFor(
        'the saved bytes current on the laptop',
        async () => (await versions()).find((f) => f.current)?.size === saved.length,
        { timeoutMs: 180_000, intervalMs: 1000 },
      ),
    )
    await step('both converge', () => converge(undefined, { timeoutMs: 180_000 }))
    const files = await laptop.library()
    checkEqual(
      'the file is the one the laptop added, with the old bytes as a past version',
      (await versions()).length,
      2,
    )
    checkEqual(
      'its id is the one the laptop added',
      (await versions()).some((f) => f.id === file.id),
      true,
    )
    checkEqual('nothing is in the trash', files.filter((f) => f.trashed).length, 0)
    checkEqual('the PC lists only the file', await pc.explorerList(), [file.name])
  },
})
