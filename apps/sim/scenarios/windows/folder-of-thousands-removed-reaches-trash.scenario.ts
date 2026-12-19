import { defineScenario } from '../../src/scenario'

const FILES = 2_000

export default defineScenario({
  name: "every file of a folder of two thousand removed at once from the PC's File Explorer folder reaches the laptop's trash",
  description:
    "The laptop adds two thousand files to one folder, which the PC's File Explorer folder lists. A program on the PC removes the whole folder with one file system call, not through File Explorer's Recycle Bin. Windows calls back about the folder and the files in it, and where the callbacks come faster than the provider takes them it drops some, and the rebuild that follows sends the delete from the provider's rows. Which of the two sent it is noted, since a run on a fast PC can take every callback. The laptop ends with every one of the files in the trash, and the folder does not come back on the PC.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 40 * 60_000,
  async run(ctx) {
    const { devices, seed, converge, step, checkEqual, waitFor, note } = ctx
    const { pc, laptop } = devices
    const files = await step(`laptop adds ${FILES} files to a folder`, () =>
      seed('laptop', { count: FILES, size: 512, dir: 'many' }),
    )
    await step('both converge', () => converge(undefined, { timeoutMs: 20 * 60_000 }))
    await step('the folder lists every file on the PC', () =>
      waitFor(
        'the PC folder to list every file',
        async () => (await pc.explorerList('many').catch(() => [])).length === FILES,
        { timeoutMs: 10 * 60_000, intervalMs: 2000 },
      ),
    )
    await step('remove the folder at once', () => pc.explorerRemove('many'))
    const trashed = async () => {
      const ids = new Set(files.map((f) => f.id))
      return (await laptop.library()).filter((f) => ids.has(f.id) && f.trashed).length
    }
    await step("every file reaches the laptop's trash", () =>
      waitFor('every file in the trash on the laptop', async () => (await trashed()) === FILES, {
        timeoutMs: 15 * 60_000,
        intervalMs: 5000,
      }),
    )
    await step('both converge', () => converge(undefined, { timeoutMs: 15 * 60_000 }))
    checkEqual('the laptop has every file in the trash', await trashed(), FILES)
    checkEqual(
      "the files are one trash entry on the laptop, the folder's",
      await laptop.sql(
        `SELECT trashedFolder, count(*) AS n FROM files
         WHERE kind = 'file' AND trashedAt IS NOT NULL GROUP BY trashedFolder, trashedAt`,
      ),
      [{ trashedFolder: 'many', n: FILES }],
    )
    // A rebuild logs the changes it sends as `missed_changes_sent`, and the
    // running provider logs the folder's delete as `trashed`.
    const log = await pc.providerLog(100_000)
    note(
      /\[folder\] missed_changes_sent\b/.test(log)
        ? 'Windows dropped callbacks, and a rebuild sent the delete'
        : 'the running provider took every callback and sent the delete',
    )
    checkEqual('the folder stays gone from the PC', await pc.explorerList(), [])
  },
})
