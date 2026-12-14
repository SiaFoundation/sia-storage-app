import { MOCK_PHRASE } from '@siastorage/mock-network/protocol'
import { defineScenario } from '../../src/scenario'
import { signedIn } from './sign-in'

export default defineScenario({
  name: 'a phone signing in to an account that already has files enters its phrase and gets the library',
  description:
    "The laptop has four files on the account. The phone starts with no account, and the network tells it it is reconnecting. The phone enters the account's recovery phrase, signs in under the key the laptop registered, and syncs the laptop's files.",
  devices: { laptop: 'cli', phone: 'phone-signed-out' },
  timeoutMs: 8 * 60_000,
  async run({ devices: { phone }, network, seed, converge, step, checkEqual, waitFor, capture }) {
    const ui = phone.ui()

    await step('the laptop adds four files', async () => {
      await seed('laptop', { count: 4, size: 32 * 1024 })
      await converge(['laptop'])
    })

    await step('the phone opens on its welcome screen', () =>
      ui.waitFor({ id: 'welcome-sign-in-button' }, 60_000),
    )
    await step('sign in', () => ui.tap({ id: 'welcome-sign-in-button' }))
    await step('the recovery phrase screen opens', () => ui.waitFor({ id: 'recovery-title' }))
    checkEqual(
      'the network told the phone it was reconnecting, and not the laptop before it',
      (await network.auth()).requests.map((r) => [r.device, r.reconnecting]),
      [
        ['laptop', false],
        ['phone', true],
      ],
    )

    await step('choose to enter an existing phrase', () => ui.tap({ id: 'recovery-toggle-manual' }))
    await step("enter the account's phrase", () =>
      ui.type({ id: 'recovery-phrase-input' }, MOCK_PHRASE),
    )
    await capture('phrase-entered', ['phone'])
    await step('continue', async () => {
      await ui.hideKeyboard()
      await ui.tap({ id: 'recovery-continue-button' })
    })
    await step('the phone signs in', () => signedIn(phone, { waitFor }))

    checkEqual(
      'the network still holds one app key, since both devices use one phrase',
      (await network.auth()).appKeys.length,
      1,
    )
    const { files } = await step('the phone and the laptop agree', () => converge())
    checkEqual("the phone has the laptop's four files", files, 4)
  },
})
