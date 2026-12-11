import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

/** Between two changes, far longer than the clocks of this Mac and the VM differ. */
const APART_MS = 3_000

export default defineScenario({
  name: "a rename made in File Explorer while the app is closed wins over the laptop's later one when the change journal cannot say when it was made",
  description:
    "The laptop adds a file, which the PC's File Explorer folder lists, and the app on the PC is quit. The file is renamed in File Explorer, and moments later the laptop renames it too. The position the provider saved in the volume's change journal is made to name another journal, as one deleted and made again does. When the app opens again, the provider cannot tell when the PC's rename was made, sends it as made when the app started, and says so in its log, so the PC's name wins on both devices over the laptop's later one.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 10 * 60_000,
  async run(ctx) {
    const { devices, converge, step, check, checkEqual, waitFor } = ctx
    const { pc, laptop } = devices
    const [file] = await laptopFilesInExplorer(ctx, 1, 16 * 1024)

    await step('quit the app on the PC', () => pc.stop())
    await step('rename the file in File Explorer', () =>
      pc.explorerRename(file.name, 'from-pc.bin'),
    )
    await Bun.sleep(APART_MS)
    await step('the laptop renames it later', () =>
      laptop.call('files.renameFile', file.id, 'from-laptop.bin'),
    )
    await step('the journal position no longer names the volume journal', () =>
      pc.forgetJournalPosition(),
    )
    await step('open the app again', () => pc.start())

    const name = async (device: typeof pc | typeof laptop) =>
      (await device.library()).find((f) => f.id === file.id && f.current)?.name
    await step('both devices settle on a name', () =>
      waitFor(
        "the PC's name on both devices",
        async () => (await name(laptop)) === 'from-pc.bin' && (await name(pc)) === 'from-pc.bin',
        { timeoutMs: 180_000, intervalMs: 1000 },
      ),
    )
    await step('both converge', () => converge(undefined, { timeoutMs: 180_000 }))
    checkEqual('the laptop has the PC name', await name(laptop), 'from-pc.bin')
    checkEqual("the PC's folder shows its name", await pc.explorerList(), ['from-pc.bin'])
    const log = await pc.providerLog(400)
    check(
      'the provider logs that the journal could not say when the changes were made, and why',
      /journal_gap.*recreated/.test(log),
      log
        .split('\n')
        .filter((l) => l.includes('journal_gap') || l.includes('missed_changes'))
        .join('\n'),
    )
  },
})
