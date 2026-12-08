import { defineScenario } from '../../src/scenario'
import { laptopFilesInExplorer } from './folder'

/**
 * How long the app here lets the folder's removal go without a line from the
 * provider before ending it. The longest gap between the provider's lines is
 * one PowerShell call, which has to fit within it, and deleting `FILES`
 * placeholders has to take several times as long, which the scenario checks.
 */
const QUIET_MS = 3000
const FILES = 30_000

export default defineScenario({
  name: 'signing out on the PC removes a File Explorer folder too large to delete within the time the app allows a quiet removal',
  description: `The PC's app runs with the removal's quiet limit cut to ${QUIET_MS / 1000} seconds, and the laptop adds ${FILES} files, which the PC's folder lists. Signing out on the PC, through the app's More menu and its dialog, has the provider delete every placeholder, which takes several times the limit. The provider prints a line every 100 files and before each PowerShell call, so the app lets it finish: the folder and its sync root registration are gone, the app logged no removal ended for going quiet, and the library was wiped. The app then signs in and serves the folder again.`,
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 12 * 60_000,
  async run(ctx) {
    const { devices, step, precondition, check, checkEqual, waitFor } = ctx
    const { pc } = devices
    await step(`the app starts again with a ${QUIET_MS / 1000} second quiet limit`, () =>
      pc.start({ appEnv: { SIA_REMOVE_QUIET_MS: String(QUIET_MS) } }),
    )
    await laptopFilesInExplorer(ctx, FILES, 256, {
      convergeTimeoutMs: 5 * 60_000,
      listTimeoutMs: 3 * 60_000,
    })

    await step('the PC signs out through the app', () => pc.signOut())
    const started = Date.now()
    // The app logs `remove_timed_out` when it ends the removal, and
    // `sign_out_mount_still_registered` when it then holds the wipe.
    const gaveUp = (log: string) =>
      log.includes('remove_timed_out') || log.includes('sign_out_mount_still_registered')
    let removedAfterMs: number | null = null
    await step('the folder is removed, or the app gives up on it', () =>
      waitFor(
        'the folder to go or the app to give up',
        async () => {
          if ((await pc.explorerFolders()).length === 0) {
            removedAfterMs = Date.now() - started
            return true
          }
          return gaveUp(await pc.appLog(200))
        },
        { timeoutMs: 3 * 60_000, intervalMs: 500 },
      ),
    )

    const log = await pc.appLog(500)
    check(
      'the app did not end the removal for going quiet',
      !log.includes('remove_timed_out'),
      log
        .split('\n')
        .filter((line) => line.includes('remove_'))
        .join('\n'),
    )
    checkEqual('nothing is left at the folder or beside it', await pc.explorerFolders(), [])
    checkEqual(
      'Windows no longer has the folder as a sync root',
      await pc.syncRootRegistered(),
      false,
    )
    await step('the library is wiped', () =>
      waitFor('the account to be deleted', async () => !(await pc.hasAccount()), {
        timeoutMs: 60_000,
        intervalMs: 500,
      }),
    )
    check(
      'the app did not hold the wipe for the folder',
      !(await pc.appLog(500)).includes('sign_out_mount_still_registered'),
    )
    if (removedAfterMs !== null) {
      const ms: number = removedAfterMs
      ctx.note(`The folder was removed ${(ms / 1000).toFixed(1)}s after signing out.`)
      await precondition(
        `the removal took more than three times the ${QUIET_MS / 1000} second quiet limit`,
        async () => ms > 3 * QUIET_MS,
      )
    }

    await step('the app signs in and starts again', () => pc.start())
    await step('the folder lists the laptop files again', () =>
      waitFor(
        'the folder to list every file',
        async () => (await pc.explorerList()).filter((n) => !n.startsWith('.')).length === FILES,
        { timeoutMs: 5 * 60_000, intervalMs: 1000 },
      ),
    )
  },
})
