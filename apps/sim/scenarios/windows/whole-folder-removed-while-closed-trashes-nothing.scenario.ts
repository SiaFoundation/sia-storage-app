import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

export default defineScenario({
  name: "the PC's whole File Explorer folder removed while the app is closed trashes nothing, and comes back",
  description:
    "The laptop adds three files, which the PC's File Explorer folder lists. The app on the PC is quit and the whole folder is removed, as by a user deleting the folder itself or a cleanup program. Read against the provider's rows, every item would be gone, but a folder that is gone was not emptied item by item. When the app opens again, the laptop's trash stays empty, and the folder comes back with every file in it.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 10 * 60_000,
  async run(ctx) {
    const { devices, converge, step, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const files = await laptopFilesInExplorer(ctx, 3, 4 * 1024)

    await step('quit the app on the PC', () => pc.stop())
    await step('remove the whole folder while the app is closed', () => pc.explorerRemove(''))
    await step('open the app again', () => pc.start())
    await step('the folder lists every file again', () =>
      waitFor(
        'the PC folder to list the files again',
        async () => {
          const names: string[] = await pc.explorerList().catch(() => [])
          return files.every((f) => names.includes(f.name))
        },
        { timeoutMs: 120_000, intervalMs: 1000 },
      ),
    )
    // Time for a delete the PC sent to reach the laptop.
    await Bun.sleep(5000)
    await step('both converge', () => converge(undefined, { timeoutMs: 120_000 }))
    const ids = new Set(files.map((f) => f.id))
    checkEqual(
      "the laptop's trash holds none of the files",
      (await laptop.library()).filter((f) => ids.has(f.id) && f.trashed).map((f) => f.name),
      [],
    )
    checkEqual(
      "the PC's folder lists every file",
      [...(await pc.explorerList())].sort(),
      files.map((f) => f.name).sort(),
    )
  },
})
