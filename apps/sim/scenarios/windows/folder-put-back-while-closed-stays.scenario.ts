import { defineScenario } from '../../src/scenario'

export default defineScenario({
  name: "a folder put back from the Recycle Bin while the PC's app is closed stays in its File Explorer folder, with its file, and comes back on the laptop",
  description:
    "The PC makes a folder holding a file in its File Explorer folder, which reaches the laptop. The PC deletes the folder to the Recycle Bin with the app running, and the laptop ends with the file in the trash. The app on the PC is quit, and the folder is put back from the Recycle Bin. When the app opens again, the folder and its file stay in the PC's folder, and the laptop has the file out of the trash, as the same file, in that folder.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 10 * 60_000,
  async run(ctx) {
    const { devices, converge, step, precondition, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const bytes = new TextEncoder().encode('a file in a folder put back')
    await step('make a folder with a file in it', () => pc.explorerWrite('docs/a.txt', bytes))
    const onLaptop = async () =>
      (await laptop.library()).find((f) => f.name === 'a.txt' && f.current)
    const added = await step('the laptop has the file', async () => {
      await waitFor('docs/a.txt on the laptop', async () => (await onLaptop()) !== undefined, {
        timeoutMs: 120_000,
        intervalMs: 1000,
      })
      return (await onLaptop())?.id
    })
    await step('delete the folder to the Recycle Bin', () => pc.explorerRecycle('docs'))
    await precondition('the laptop has the file in the trash', () =>
      waitFor('the file in the trash on the laptop', async () => (await onLaptop())?.trashed, {
        timeoutMs: 120_000,
        intervalMs: 1000,
      }),
    )
    await step('quit the app on the PC', () => pc.stop())
    await step('put the folder back from the Recycle Bin while the app is closed', () =>
      pc.explorerPutBack('docs'),
    )
    await step('open the app again', () => pc.start())
    await step('the laptop has the file back', () =>
      waitFor(
        'the file out of the trash on the laptop',
        async () => (await onLaptop())?.trashed === false,
        {
          timeoutMs: 180_000,
          intervalMs: 1000,
        },
      ),
    )
    await step('both converge', () => converge(undefined, { timeoutMs: 180_000 }))
    checkEqual('the laptop has the same file back', (await onLaptop())?.id, added)
    checkEqual('the folder stays in the PC folder', await pc.explorerList(), ['docs'])
    checkEqual('the file stays in the folder', await pc.explorerList('docs'), ['a.txt'])
  },
})
