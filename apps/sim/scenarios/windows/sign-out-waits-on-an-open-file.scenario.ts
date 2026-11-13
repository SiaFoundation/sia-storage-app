import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

export default defineScenario({
  name: 'taking the File Explorer folder down as sign-out does leaves a file a program on the PC holds open until the program closes it, and the folder comes back afterwards',
  description:
    "The laptop adds two files and a program on the PC opens one of them in the folder, letting nobody delete it. The app stops and its provider takes the folder down as signing out does. It deletes the other file and unregisters the folder, but Windows keeps it from deleting the open file or moving the folder, so it exits saying it is not done and the folder stays at its name with only that file. Once the program closes the file the provider's next try deletes it and the folder, and leaves nothing beside it. The app then starts and serves the folder again with both files.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 8 * 60_000,
  async run(ctx) {
    const { devices, step, checkEqual, waitFor } = ctx
    const { pc } = devices
    const [open, other] = await laptopFilesInExplorer(ctx, 2, 64 * 1024)
    await step('a program on the PC opens the first file and holds it open', () =>
      pc.holdOpen(open.name),
    )

    try {
      const code = await step('the app stops and its provider takes the folder down', () =>
        pc.takeFolderDown(),
      )
      checkEqual('the provider exits saying it is not done', code, 2)
      checkEqual(
        'the folder stays at its name with only the open file',
        (await pc.explorerList()).filter((name) => !name.startsWith('.')),
        [open.name],
      )
    } finally {
      await step('the program closes the file', () => pc.release(open.name))
    }

    const code = await step('the provider takes the folder down again', () => pc.takeFolderDown())
    checkEqual('the provider exits saying it is done', code, 0)
    checkEqual('nothing is left at the folder or beside it', await pc.explorerFolders(), [])

    await step('the app starts again', () => pc.start())
    await step('the folder lists both files', () =>
      waitFor(
        'the folder to list both files',
        async () =>
          (await pc.explorerList()).sort().join() === [open.name, other.name].sort().join(),
        { timeoutMs: 60_000, intervalMs: 500 },
      ),
    )
  },
})
