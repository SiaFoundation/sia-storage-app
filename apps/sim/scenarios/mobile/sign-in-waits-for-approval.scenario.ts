import { defineScenario } from '../../src/scenario'
import { settleRequest } from './sign-in'

export default defineScenario({
  name: 'a phone signing in waits for the request to be approved, and a denied one returns it to the welcome screen',
  description:
    'The phone starts with no account. Its first request is held and then denied: the phone waits on its welcome screen, registers nothing, and offers Sign In again. The denial is logged as an approval error, the way a real phone logs one. Its second request is sent over a slow network, so the phone shows it is connecting before the request arrives, and once it arrives it is approved and the phone reaches the recovery phrase screen.',
  devices: { phone: 'phone-signed-out' },
  timeoutMs: 5 * 60_000,
  async run({ devices: { phone }, network, step, check, checkEqual, waitFor, capture }) {
    const ui = phone.ui()
    const requestStates = async () => (await network.auth()).requests.map((r) => r.state)

    await step('the app opens on its welcome screen', () =>
      ui.waitFor({ id: 'welcome-sign-in-button' }, 60_000),
    )
    await step('hold approvals for the test to settle', () => network.setApprovalMode('manual'))

    await step('sign in', () => ui.tap({ id: 'welcome-sign-in-button' }))
    await step('the phone waits for the approval', () =>
      ui.waitFor({ id: 'welcome-connecting-text' }),
    )
    // Long enough for a phone that did not wait to have moved on.
    await step('leave the request unsettled', () => Bun.sleep(3000))
    check(
      'the phone is still waiting while the request is unsettled',
      (await ui.isVisible({ id: 'welcome-connecting-text' })) &&
        !(await ui.isVisible({ id: 'recovery-title' })),
    )
    checkEqual('one request is pending', await requestStates(), ['pending'])

    await step('deny the request', () => settleRequest({ network, waitFor }, 'phone', 'deny'))
    await step('the phone offers Sign In again', () => ui.waitFor({ id: 'welcome-sign-in-button' }))
    await capture('denied', ['phone'])
    checkEqual('a denied request registers no key', (await network.auth()).appKeys, [])
    const authErrors = () =>
      phone.sql<{ message: string }>(
        `SELECT message FROM logs WHERE scope = 'sdk'
         AND message IN ('approval_error', 'connection_request_error') ORDER BY id`,
      )
    await step('the phone logs why it stopped', () =>
      waitFor('an sdk error in the log', async () => (await authErrors()).length > 0),
    )
    checkEqual(
      'the denial is logged as an approval error, as on a real phone',
      (await authErrors()).map((r) => r.message),
      ['approval_error'],
    )

    await step('slow the network so the next request arrives late', () =>
      network.setConditions({ latencyMs: 10_000 }),
    )
    await step('sign in again', async () => {
      await ui.tap({ id: 'welcome-sign-in-button' })
      await ui.waitFor({ id: 'welcome-connecting-text' })
    })
    checkEqual(
      'the phone shows it is connecting before its request reaches the network',
      await requestStates(),
      ['denied'],
    )
    await step('approve the request once it arrives', () =>
      settleRequest({ network, waitFor }, 'phone', 'approve'),
    )
    await step('restore the network', () => network.setConditions({ latencyMs: 0 }))
    await step('the recovery phrase screen opens', () => ui.waitFor({ id: 'recovery-title' }))
    checkEqual('the first request was denied and the second approved', await requestStates(), [
      'denied',
      'approved',
    ])
  },
})
