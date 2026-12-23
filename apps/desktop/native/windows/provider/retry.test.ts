import { describe, expect, it } from 'bun:test'
import { nextRetryMs, RETRY_MAX_MS } from './retry'

describe('the wait after a provider pass that failed', () => {
  it('doubles up to a minute while the daemon answers and the pass still fails', () => {
    const waits = [1000]
    for (let i = 0; i < 8; i++) waits.push(nextRetryMs(waits.at(-1) ?? 0, 1000, true))
    expect(waits).toEqual([
      1000,
      2000,
      4000,
      8000,
      16_000,
      32_000,
      RETRY_MAX_MS,
      RETRY_MAX_MS,
      RETRY_MAX_MS,
    ])
  })

  it('stays at a second while the daemon cannot be reached, even after passes that backed off', () => {
    expect(nextRetryMs(RETRY_MAX_MS, 1000, false)).toBe(1000)
    expect(nextRetryMs(1000, 1000, false)).toBe(1000)
  })
})
