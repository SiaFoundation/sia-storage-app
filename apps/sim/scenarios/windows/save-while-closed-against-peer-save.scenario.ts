import { fileHash, sha256 } from '../../src/integrity'
import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

/** Between two saves, far longer than the clocks of this Mac and the VM differ. */
const APART_MS = 3_000

export default defineScenario({
  name: "a save made in the PC's File Explorer folder while the app is closed is current only where it is later than the laptop's save of the same file",
  description:
    "The laptop adds two files, which the PC opens in its File Explorer folder, and the app on the PC is quit. The first file is saved over in File Explorer, moments later the laptop saves a new version of both, and moments after that the second file is saved over in File Explorer. When the app opens again, the PC sends each save with the time it was made, so on both devices the first file's current version is the laptop's and the second file's is the PC's, and the PC's folder shows those bytes.",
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
    await step('the PC opens both files', async () => {
      await pc.explorerRead(first.name)
      await pc.explorerRead(second.name)
    })
    const bytes = () => crypto.getRandomValues(new Uint8Array(24 * 1024))
    const fromPc = { first: bytes(), second: bytes() }
    const fromLaptop = { first: bytes(), second: bytes() }

    await step('quit the app on the PC', () => pc.stop())
    await step('the first file is saved over in File Explorer', () =>
      pc.explorerWrite(first.name, fromPc.first),
    )
    await Bun.sleep(APART_MS)
    await step('the laptop saves a new version of both', async () => {
      await laptop.call('provider.write', first.id, laptop.stage(fromLaptop.first))
      await laptop.call('provider.write', second.id, laptop.stage(fromLaptop.second))
    })
    await Bun.sleep(APART_MS)
    await step('the second file is saved over in File Explorer', () =>
      pc.explorerWrite(second.name, fromPc.second),
    )
    await step('open the app again', () => pc.start())

    const current = async (device: typeof pc | typeof laptop) => {
      const files = (await device.library()).filter((f) => f.current)
      return [first.name, second.name].map((name) => {
        const file = files.find((f) => f.name === name)
        return file ? fileHash(file.hash) : null
      })
    }
    const expected = [sha256(fromLaptop.first), sha256(fromPc.second)]
    await step('both devices settle on the later save of each file', () =>
      waitFor(
        "the laptop's save of the first file and the PC's of the second, current on both devices",
        async () =>
          JSON.stringify(await current(laptop)) === JSON.stringify(expected) &&
          JSON.stringify(await current(pc)) === JSON.stringify(expected),
        { timeoutMs: 240_000, intervalMs: 1000 },
      ),
    )
    await step('both converge', () => converge(undefined, { timeoutMs: 240_000 }))
    checkEqual('the laptop shows the later save of each file', await current(laptop), expected)
    const shown = await waitFor(
      "the PC's folder to show the later save of each file",
      async () => {
        const read = [
          sha256(await pc.explorerRead(first.name)),
          sha256(await pc.explorerRead(second.name)),
        ]
        return JSON.stringify(read) === JSON.stringify(expected) ? read : false
      },
      { timeoutMs: 120_000, intervalMs: 2000 },
    )
    checkEqual("the PC's folder shows the later save of each file", shown, expected)
    const older = (await laptop.library()).filter(
      (f) => f.name === first.name && !f.current && fileHash(f.hash) === sha256(fromPc.first),
    )
    checkEqual("the laptop keeps the PC's earlier save as an older version", older.length, 1)
  },
})
