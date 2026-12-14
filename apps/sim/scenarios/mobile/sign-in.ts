/** Steps the phone sign-in scenarios share: reading a screen and waiting for the app to finish signing in. */
import type { PhoneDevice } from '../../src/devices'
import type { DeviceMap, ScenarioContext } from '../../src/scenario'
import type { UiDriver } from '../../src/ui/driver'

/** The text of the visible element with this test id, or null when it is not on screen. */
export async function readId(ui: UiDriver, id: string): Promise<string | null> {
  const element = (await ui.describe()).find((el) => el.id === id)
  return element?.text ?? element?.label ?? null
}

/**
 * Approves or denies the device's pending connection request once it reaches
 * the network. The welcome screen shows its connecting text before the app
 * sends the request, so an `approve()` made as soon as the text shows can
 * settle nothing, and the phone then waits on its request with no timeout.
 */
export async function settleRequest(
  ctx: Pick<ScenarioContext<DeviceMap>, 'network' | 'waitFor'>,
  device: string,
  decision: 'approve' | 'deny',
): Promise<void> {
  const request = await ctx.waitFor(`a pending connection request from ${device}`, async () =>
    (await ctx.network.auth()).requests.find((r) => r.device === device && r.state === 'pending'),
  )
  const settled = await ctx.network[decision](request.id)
  if (settled !== 1) throw new Error(`Request ${request.id} was no longer pending to ${decision}`)
}

type Status = { hasOnboarded: boolean; isInitializing: boolean; isConnected: boolean }

/**
 * Waits until the app has finished onboarding, started and connected, which
 * is what Continue on the recovery phrase screen leads to.
 */
export function signedIn(
  phone: PhoneDevice,
  ctx: Pick<ScenarioContext<DeviceMap>, 'waitFor'>,
): Promise<void> {
  return ctx
    .waitFor(
      'the phone to finish signing in',
      async () => {
        const s = await phone.call<Status>('sim.status')
        return s.hasOnboarded && !s.isInitializing && s.isConnected
      },
      { timeoutMs: 120_000, intervalMs: 500 },
    )
    .then(() => undefined)
}
