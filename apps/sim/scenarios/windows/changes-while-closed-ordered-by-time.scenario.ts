import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

/** Between two changes, far longer than the clocks of this Mac and the VM differ. */
const APART_MS = 3_000

export default defineScenario({
  name: "a rename made in the PC's File Explorer folder while the app is closed wins over the laptop's earlier rename and loses to its later one",
  description:
    "The laptop adds two files, which the PC's File Explorer folder lists, and the app on the PC is quit. The laptop renames the second file. Moments later both files are renamed in File Explorer on the PC, and moments after that the laptop renames the first file again. When the app on the PC opens, each file has the name its later rename gave it on both devices: the first the laptop's, the second the PC's.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 10 * 60_000,
  async run(ctx) {
    const { devices, converge, step, precondition, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const [first, second] = await laptopFilesInExplorer(ctx, 2, 16 * 1024)
    await precondition(
      "this Mac's clock and the VM's are within a second of each other",
      async () => {
        const before = Date.now()
        const vm = await pc.clock()
        const after = Date.now()
        return vm > before - 1_000 && vm < after + 1_000
      },
    )

    await step('quit the app on the PC', () => pc.stop())
    await step('the laptop renames the second file', () =>
      laptop.call('files.renameFile', second.id, 'second-from-laptop.bin'),
    )
    await Bun.sleep(APART_MS)
    await step('both files are renamed in File Explorer', async () => {
      await pc.explorerRename(first.name, 'first-from-pc.bin')
      await pc.explorerRename(second.name, 'second-from-pc.bin')
    })
    await Bun.sleep(APART_MS)
    await step('the laptop renames the first file', () =>
      laptop.call('files.renameFile', first.id, 'first-from-laptop.bin'),
    )
    await step('open the app again', () => pc.start())

    const names = async (device: typeof pc | typeof laptop) => {
      const files = new Map((await device.library()).filter((f) => f.current).map((f) => [f.id, f]))
      return [files.get(first.id)?.name, files.get(second.id)?.name]
    }
    const expected = ['first-from-laptop.bin', 'second-from-pc.bin']
    await step('both devices settle on the later names', () =>
      waitFor(
        'each file under its later name on both devices',
        async () =>
          JSON.stringify(await names(pc)) === JSON.stringify(expected) &&
          JSON.stringify(await names(laptop)) === JSON.stringify(expected),
        { timeoutMs: 180_000, intervalMs: 1000 },
      ),
    )
    await step('both converge', () => converge(undefined, { timeoutMs: 180_000 }))
    checkEqual('the laptop has each file under its later name', await names(laptop), expected)
    checkEqual('the PC has each file under its later name', await names(pc), expected)
    checkEqual(
      "the PC's folder shows the later names",
      [...(await pc.explorerList())].sort(),
      [...expected].sort(),
    )
  },
})
