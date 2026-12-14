import { defineScenario } from '../../src/scenario'

export default defineScenario({
  name: 'a PC that signs out has no File Explorer folder until it signs in again',
  description:
    'The PC signs out through the app, which removes the File Explorer folder, wipes the library and relaunches signed out. The relaunched app settles its folder by removing whatever is left of it rather than adding it back, so nothing is at its path and Windows has no sync root for it. Signing in again brings the folder back.',
  devices: { pc: 'windows' },
  timeoutMs: 8 * 60_000,
  async run({ devices: { pc }, step, check, checkEqual, waitFor }) {
    // Each launch logs `[mount] state` once it has added the folder, or
    // `[mount] cleared` once a launch with no account has removed what was
    // left of it. The app's log outlives the sign-out's wipe, so the lines of
    // every launch are counted.
    const settled = async () =>
      (await pc.appLog(100_000))
        .split('\n')
        .filter((line) => line.includes('[mount] state') || line.includes('[mount] cleared')).length
    const before = await settled()

    await step('the PC signs out through the app', () => pc.signOut())
    await step('the library is wiped', () =>
      waitFor('the account to be deleted', async () => !(await pc.hasAccount()), {
        timeoutMs: 120_000,
        intervalMs: 500,
      }),
    )
    await step('the app relaunches signed out and settles its folder', () =>
      waitFor(
        'the relaunched app to add or remove its folder',
        async () => (await settled()) > before,
        {
          timeoutMs: 120_000,
          intervalMs: 1000,
        },
      ),
    )
    checkEqual('nothing is at the folder', await pc.explorerFolders(), [])
    checkEqual('Windows has no sync root for the folder', await pc.syncRootRegistered(), false)

    await step('the PC signs in from the command line and the app starts again', () => pc.start())
    check('Windows has the folder as a sync root again', await pc.syncRootRegistered())
    checkEqual('the folder is back', (await pc.explorerFolders()).length, 1)
  },
})
