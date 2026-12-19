import { sha256 } from '../../src/integrity'
import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

export default defineScenario({
  name: "a file put back from the Recycle Bin while the PC's app is closed stays in its File Explorer folder and comes back on the laptop",
  description:
    "The laptop adds a file, which the PC opens from its File Explorer folder, so its bytes are on the PC. The PC deletes it to the Recycle Bin with the app running, and the laptop ends with it in the trash. The app on the PC is quit, and the file is put back from the Recycle Bin. When the app opens again, the file stays in the PC's folder with its bytes, and the laptop has it out of the trash, as the same file.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 10 * 60_000,
  async run(ctx) {
    const { devices, converge, step, precondition, check, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const [file] = await laptopFilesInExplorer(ctx, 1, 32 * 1024)
    const bytes = await step('the PC opens the file', () => pc.explorerRead(file.name))
    const onLaptop = async () => (await laptop.library()).find((f) => f.id === file.id)

    await step('delete it to the Recycle Bin', () => pc.explorerRecycle(file.name))
    await precondition('the laptop has it in the trash', () =>
      waitFor('the file in the trash on the laptop', async () => (await onLaptop())?.trashed, {
        timeoutMs: 120_000,
        intervalMs: 1000,
      }),
    )
    await step('quit the app on the PC', () => pc.stop())
    await step('put the file back from the Recycle Bin while the app is closed', () =>
      pc.explorerPutBack(file.name),
    )
    await step('open the app again', () => pc.start())

    await step('the laptop has it back', () =>
      waitFor(
        'the file out of the trash on the laptop',
        async () => (await onLaptop())?.trashed === false,
        { timeoutMs: 180_000, intervalMs: 1000 },
      ),
    )
    await step('both converge', () => converge(undefined, { timeoutMs: 180_000 }))
    checkEqual('the laptop has the file out of the trash', (await onLaptop())?.trashed, false)
    checkEqual('the file stays in the PC folder', await pc.explorerList(), [file.name])
    check(
      'the file in the PC folder keeps its bytes',
      !(await pc.explorerState(file.name)).cloudOnly,
      'cloud-only after it was put back',
    )
    checkEqual(
      'the file in the PC folder holds what it held',
      sha256(await pc.explorerRead(file.name)),
      sha256(bytes),
    )
    checkEqual(
      'the PC has one file, the one put back, and no new file',
      (await pc.library()).filter((f) => !f.trashed && f.current).map((f) => f.id),
      [file.id],
    )
  },
})
