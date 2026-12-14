import { MOCK_PHRASE } from '@siastorage/mock-network/protocol'
import { defineScenario } from '../../src/scenario'
import { readId, settleRequest, signedIn } from './sign-in'

export default defineScenario({
  name: 'a phone with no account signs in through onboarding and starts a new library',
  description:
    'The phone starts with no account on its welcome screen. Sign In sends a connection request, which the network holds until it is approved. The account is new, so the phone shows a generated recovery phrase and will not continue until it is confirmed saved. Continue registers the key the phrase derives and the app connects.',
  devices: { phone: 'phone-signed-out' },
  timeoutMs: 6 * 60_000,
  async run({ devices: { phone }, network, step, check, checkEqual, waitFor, capture }) {
    const ui = phone.ui()

    await step('the app opens on its welcome screen', () =>
      ui.waitFor({ id: 'welcome-sign-in-button' }, 60_000),
    )
    await capture('welcome', ['phone'])
    checkEqual(
      'the phone has not onboarded',
      await phone.call<boolean>('settings.getHasOnboarded'),
      false,
    )

    await step('hold the approval for the test to give', () => network.setApprovalMode('manual'))
    await step('sign in', () => ui.tap({ id: 'welcome-sign-in-button' }))
    await step('the phone waits for the approval', () =>
      ui.waitFor({ id: 'welcome-connecting-text' }),
    )
    await capture('waiting-for-approval', ['phone'])
    await step('approve the request', () => settleRequest({ network, waitFor }, 'phone', 'approve'))

    await step('a new account is shown a recovery phrase to save', () =>
      ui.waitFor({ id: 'recovery-phrase-text' }),
    )
    checkEqual(
      'the phrase shown is the generated one',
      await readId(ui, 'recovery-phrase-text'),
      MOCK_PHRASE,
    )
    await capture('new-phrase', ['phone'])
    await step('continue before confirming the phrase is saved', () =>
      ui.tap({ id: 'recovery-continue-button' }),
    )
    // Register is the first call Continue makes, and the phone does not mark
    // itself onboarded until it returns, so the network's keys show a Continue
    // that went ahead well before the phone's own state would.
    await step('give a Continue that went ahead time to register', () => Bun.sleep(3000))
    check(
      'Continue does nothing until the phrase is confirmed saved',
      (await network.auth()).appKeys.length === 0 &&
        (await ui.isVisible({ id: 'recovery-phrase-text' })),
    )
    await step('confirm the phrase is saved', () => ui.tap({ id: 'recovery-checkbox' }))
    await step('continue', () => ui.tap({ id: 'recovery-continue-button' }))
    await step('the phone signs in', () => signedIn(phone, { waitFor }))
    await capture('signed-in', ['phone'])

    const auth = await network.auth()
    checkEqual(
      'the network holds one app key, registered by the phone',
      auth.appKeys.map((k) => k.device),
      ['phone'],
    )
    checkEqual(
      'the phone was not told it was reconnecting',
      auth.requests.map((r) => r.reconnecting),
      [false],
    )
  },
})
