import { fileHash, sha256 } from '../../src/integrity'
import type { ExplorerState } from '../../src/devices/windows'
import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

/** The pause between the steps of the save, as in a program's own save. */
const STEP_MS = 300

export default defineScenario({
  name: "the backup of a save that has not uploaded, left by a program saving over the file in the PC's File Explorer folder, becomes a file of its own on a laptop",
  description:
    'The laptop adds a file and the PC opens it from the File Explorer folder. The PC goes offline and saves over the file in place, so that save cannot upload. It then saves again the way a program that keeps a backup does: the file is renamed to a backup name and the new bytes are written at the original name. The backup now holds the only copy of the first save. For the 2 seconds the provider holds the backup before sending it, File Explorer shows it out of sync with an identity that names no item, so nothing takes it for the file it came from. Back online, the laptop ends with the file at a new version holding the second save, the backup as a file of its own holding the first save, and nothing in its trash. On the PC the file is the same item as before and the backup another one, both in sync, and the provider logged no failure to mark the backup.',
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 10 * 60_000,
  async run(ctx) {
    const { devices, network, step, precondition, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const [original] = await laptopFilesInExplorer(ctx, 1, 96 * 1024)
    const backup = `${original.name}~`
    const firstSave = crypto.getRandomValues(new Uint8Array(88 * 1024))
    const secondSave = crypto.getRandomValues(new Uint8Array(80 * 1024))
    const item = (identity: string | null) => identity?.split('\n')[0]
    const version = (identity: string | null) => identity?.split('\n')[1]

    await step(`the PC opens ${original.name} from File Explorer`, () =>
      pc.explorerRead(original.name),
    )
    // A precondition that returns false ends the scenario as ERROR, so what
    // it returns otherwise is the state.
    const before = (await precondition(
      `the PC holds ${original.name} as an in-sync placeholder`,
      async () => {
        const shown = await pc.explorerState(original.name)
        return shown.placeholder && shown.inSync && !shown.cloudOnly ? shown : false
      },
    )) as ExplorerState

    await step('the PC goes offline', () => network.setOffline('pc', true))
    await step(`the PC saves over ${original.name} in place`, () =>
      pc.explorerWrite(original.name, firstSave),
    )
    await step('the provider hands the save to the daemon, which cannot upload it', () =>
      waitFor(
        `${original.name} to name a new version, out of sync`,
        async () => {
          const shown = await pc.explorerState(original.name)
          return (
            !shown.inSync &&
            item(shown.identity) === item(before.identity) &&
            version(shown.identity) !== version(before.identity)
          )
        },
        { timeoutMs: 30_000, intervalMs: 250 },
      ),
    )

    await step(`the PC saves over ${original.name} again, leaving ${backup}`, async () => {
      await pc.explorerRename(original.name, backup)
      await Bun.sleep(STEP_MS)
      await pc.explorerWrite(original.name, secondSave)
    })
    const held = await step('the provider marks the backup while it holds it', () =>
      waitFor(
        `${backup} to name no item`,
        async () => {
          const shown = await pc.explorerState(backup)
          return item(shown.identity) === '' ? shown : false
        },
        { timeoutMs: 10_000, intervalMs: 100 },
      ),
    )
    checkEqual(
      'while held, the backup is an out-of-sync placeholder with its bytes on the PC',
      { placeholder: held.placeholder, inSync: held.inSync, cloudOnly: held.cloudOnly },
      { placeholder: true, inSync: false, cloudOnly: false },
    )

    await step('the PC comes back online', () => network.setOffline('pc', false))
    const saved = await step(`the laptop gets the second save of ${original.name}`, () =>
      waitFor(
        `${original.name} with the second save on the laptop`,
        async () =>
          (await laptop.library()).find(
            (f) =>
              f.name === original.name &&
              f.current &&
              f.uploaded &&
              fileHash(f.hash) === sha256(secondSave),
          ),
        { timeoutMs: 120_000, intervalMs: 1000 },
      ),
    )
    const copy = await step(`the laptop gets ${backup} as a file of its own`, () =>
      waitFor(
        `${backup} with the first save on the laptop`,
        async () =>
          (await laptop.library()).find(
            (f) =>
              f.name === backup &&
              f.current &&
              f.uploaded &&
              fileHash(f.hash) === sha256(firstSave),
          ),
        { timeoutMs: 120_000, intervalMs: 1000 },
      ),
    )
    await step('both converge', () => ctx.converge())

    const library = await laptop.library()
    checkEqual(
      'the laptop holds the second save as the current version of the file and the original as an older one',
      library
        .filter((f) => f.name === original.name)
        .map((f) => [f.id, f.current])
        .sort(),
      [
        [original.id, false],
        [saved.id, true],
      ].sort(),
    )
    checkEqual(
      'the laptop holds the backup once',
      library.filter((f) => f.name === backup).map((f) => f.id),
      [copy.id],
    )
    checkEqual(
      'the laptop has nothing in its trash',
      library.filter((f) => f.trashed).map((f) => f.name),
      [],
    )
    checkEqual(
      'the File Explorer folder holds the file and its backup',
      (await pc.explorerList()).sort(),
      [original.name, backup].sort(),
    )
    const [file, kept] = await waitFor(
      'both to show as in sync in File Explorer',
      async () => {
        const states = await pc.explorerStates([original.name, backup])
        return states.every((s) => s.inSync) ? states : false
      },
      { timeoutMs: 60_000, intervalMs: 1000 },
    )
    checkEqual(
      'File Explorer shows the file as the same item as before',
      item(file.identity),
      item(before.identity),
    )
    checkEqual(
      'File Explorer shows the backup as another item, in sync',
      { other: item(kept.identity) !== item(before.identity), named: item(kept.identity) !== '' },
      { other: true, named: true },
    )
    checkEqual(
      'the provider logged no failure to mark the backup',
      (await pc.providerLog(500)).includes('backup_unmarked'),
      false,
    )
  },
})
