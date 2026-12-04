import { fileHash, sha256 } from '../../src/integrity'
import type { ExplorerState, WindowsDevice } from '../../src/devices/windows'
import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

/**
 * The pause between the steps of a save. It is shorter than the 2 seconds the
 * provider holds a rename or a delete before telling the daemon, which is
 * how it tells one save's steps from a person's rename or delete.
 */
const STEP_MS = 300

/** Two ways programs save over a file, each by replacing it with a new one. */
const SAVES: Array<{
  how: string
  scratch: string[]
  save(pc: WindowsDevice, name: string, bytes: Uint8Array): Promise<void>
}> = [
  {
    how: 'the way Word does',
    scratch: ['~WRL0001.tmp', '~WRD0002.tmp'],
    async save(pc, name, bytes) {
      await pc.explorerRename(name, '~WRL0001.tmp')
      await Bun.sleep(STEP_MS)
      await pc.explorerWrite('~WRD0002.tmp', bytes)
      await Bun.sleep(STEP_MS)
      await pc.explorerRename('~WRD0002.tmp', name)
      await Bun.sleep(STEP_MS)
      await pc.explorerRemove('~WRL0001.tmp')
    },
  },
  {
    how: 'by deleting it and moving a new file in',
    scratch: ['~SAVE0001.tmp'],
    async save(pc, name, bytes) {
      await pc.explorerWrite('~SAVE0001.tmp', bytes)
      await Bun.sleep(STEP_MS)
      await pc.explorerRemove(name)
      await Bun.sleep(STEP_MS)
      await pc.explorerRename('~SAVE0001.tmp', name)
    },
  },
]

export default defineScenario({
  name: "a file saved in the PC's File Explorer folder by replacing it stays the same item on a laptop, at a new version",
  description:
    'The laptop adds a file for each of two ways programs save, and the PC opens each from the File Explorer folder. The PC then saves over each a few hundred milliseconds a step. The first is saved the way Word does: the original is renamed to a backup name, the new bytes are written to a temporary file, that file is renamed to the original name, and the backup is deleted. The second is saved by writing the new bytes to a temporary file, deleting the original, and renaming the temporary file to the original name. The laptop ends with each file at a new version holding the new bytes and the first as an older version, nothing in its trash and no scratch name in its library. On the PC each file is the same placeholder item as before, in sync.',
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 10 * 60_000,
  async run(ctx) {
    const { devices, step, precondition, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const originals = await laptopFilesInExplorer(ctx, SAVES.length, 96 * 1024)
    const cases = SAVES.map((save, i) => ({
      ...save,
      original: originals[i],
      saved: crypto.getRandomValues(new Uint8Array(80 * 1024)),
    }))
    const item = (identity: string | null) => identity?.split('\n')[0]

    const before = new Map<string, ExplorerState>()
    for (const { original } of cases) {
      await step(`the PC opens ${original.name} from File Explorer`, () =>
        pc.explorerRead(original.name),
      )
      // A precondition that returns false ends the scenario as ERROR, so
      // what it returns otherwise is the state.
      const state = (await precondition(
        `the PC holds ${original.name} as an in-sync placeholder`,
        async () => {
          const shown = await pc.explorerState(original.name)
          return shown.placeholder && shown.inSync && !shown.cloudOnly ? shown : false
        },
      )) as ExplorerState
      before.set(original.id, state)
    }

    const edited = new Map<string, string>()
    for (const { how, original, saved, save } of cases) {
      await step(`the PC saves over ${original.name} ${how}`, () => save(pc, original.name, saved))
      const version = await step(`the laptop gets the new version of ${original.name}`, () =>
        waitFor(
          `${original.name} with the saved bytes on the laptop`,
          async () =>
            (await laptop.library()).find(
              (f) =>
                f.name === original.name &&
                f.current &&
                f.uploaded &&
                fileHash(f.hash) === sha256(saved),
            ),
          { timeoutMs: 120_000, intervalMs: 1000 },
        ),
      )
      edited.set(original.id, version.id)
    }
    await step('both converge', () => ctx.converge())

    const library = await laptop.library()
    for (const { how, original } of cases) {
      checkEqual(
        `saved ${how}, the laptop holds the save as the current version and the first as an older one`,
        library
          .filter((f) => f.name === original.name)
          .map((f) => [f.id, f.current])
          .sort(),
        [
          [original.id, false],
          [edited.get(original.id), true],
        ].sort(),
      )
    }
    checkEqual(
      'the laptop has nothing in its trash',
      library.filter((f) => f.trashed).map((f) => f.name),
      [],
    )
    const scratch = cases.flatMap((c) => c.scratch)
    checkEqual(
      'no scratch name reached the laptop',
      library.filter((f) => scratch.includes(f.name)).map((f) => f.name),
      [],
    )
    checkEqual(
      'the File Explorer folder holds only the saved files',
      (await pc.explorerList()).sort(),
      originals.map((f) => f.name).sort(),
    )
    for (const { how, original } of cases) {
      const after = await waitFor(
        `${original.name} to show as in sync in File Explorer`,
        async () => {
          const state = await pc.explorerState(original.name)
          return state.inSync ? state : false
        },
        { timeoutMs: 60_000, intervalMs: 1000 },
      )
      checkEqual(
        `saved ${how}, File Explorer shows the file as the same item, in sync`,
        { item: item(after.identity), placeholder: after.placeholder, inSync: after.inSync },
        { item: item(before.get(original.id)?.identity ?? null), placeholder: true, inSync: true },
      )
    }
  },
})
