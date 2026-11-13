import { defineScenario } from '../../src/scenario'
import { laptopKeepsItsChanges } from './folder'

export default defineScenario({
  name: "a folder renamed on a laptop to another case of its name keeps the bytes and the keep mark of its files in the PC's File Explorer folder",
  description:
    "The laptop adds a file and moves it into a folder named docs. On the PC the file is marked Always keep on this device, and its bytes arrive. The laptop renames the folder to Docs, which the library sends as a new folder with the old one dropped, and which Windows has at the same path. The PC's folder ends named Docs, with the file still holding its bytes and still marked to keep, and the laptop holds the file once, in Docs.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 8 * 60_000,
  async run(ctx) {
    const { devices, seed, converge, step, precondition, check, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const [file] = await step('laptop adds a file', () =>
      seed('laptop', { count: 1, size: 96 * 1024 }),
    )
    const docs = await step('the laptop moves it into a folder named docs', async () => {
      const dir = await laptop.call<{ id: string }>('directories.create', 'docs')
      await laptop.call('files.moveFile', file.id, dir.id)
      return dir
    })
    await step('both converge', () => converge())
    await step('the folder and the file appear in the File Explorer folder', () =>
      waitFor(
        'docs to list the file',
        async () =>
          (await pc.explorerList()).includes('docs') &&
          (await pc.explorerList('docs')).includes(file.name),
        { timeoutMs: 60_000, intervalMs: 500 },
      ),
    )

    await step('the file is kept on this device', () => pc.keepOnDevice(`docs/${file.name}`))
    await waitFor(
      "the file's bytes to arrive",
      async () => !(await pc.explorerState(`docs/${file.name}`)).cloudOnly,
      { timeoutMs: 60_000, intervalMs: 500 },
    )
    const held = await pc.explorerState(`docs/${file.name}`)

    await step('the laptop renames the folder to Docs', () =>
      laptop.call('directories.rename', docs.id, 'Docs'),
    )
    await precondition('the laptop has the file in Docs', async () =>
      (await laptop.library()).some((f) => f.id === file.id && f.dir === 'Docs'),
    )
    await step('both converge', () => converge())

    await step("the PC's folder takes the new name", () =>
      waitFor(
        'the folder to be named Docs',
        async () => (await pc.explorerList()).includes('Docs'),
        {
          timeoutMs: 60_000,
          intervalMs: 500,
        },
      ),
    )
    checkEqual('the folder is the only one', await pc.explorerList(), ['Docs'])
    checkEqual('the file is in it', await pc.explorerList('Docs'), [file.name])
    const after = await pc.explorerState(`Docs/${file.name}`)
    check('the file still holds its bytes', !after.cloudOnly)
    check('the file is still marked to keep', after.pinned)
    checkEqual('the file is the one that was there', after.identity, held.identity)

    await laptopKeepsItsChanges(ctx, [
      { id: file.id, name: file.name, dir: 'Docs', trashed: false },
    ])
  },
})
