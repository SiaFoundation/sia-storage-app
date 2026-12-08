import { describe, expect, it } from 'bun:test'
import { CLOCK, mockDate, modifiedStamp, shortDate } from './explorerDates'
import { FILES, FOLDERS } from './library'

const TODAY = new Date(2026, 5, 9, 15, 0)

describe("the File Explorer mock's dates", () => {
  it('writes date and time as File Explorer does, with a space and no comma', () => {
    const at = { daysAgo: 1, hour: 18, minute: 40 }
    expect(modifiedStamp(at, TODAY, 'en-US')).toBe('6/8/2026 6:40 PM')
    expect(modifiedStamp(at, TODAY, 'en-GB')).toBe('08/06/2026 18:40')
  })

  it('dates every entry today or yesterday, before the clock at 9:41 today', () => {
    const clock = mockDate(CLOCK, TODAY).getTime()
    for (const { at } of [...FOLDERS, ...FILES]) {
      const date = mockDate(at, TODAY)
      expect(date.getTime()).toBeLessThan(clock)
      expect(date.getTime()).toBeGreaterThanOrEqual(new Date(2026, 5, 8).getTime())
    }
    expect(shortDate(mockDate(CLOCK, TODAY), 'en-US')).toBe('6/9/2026')
  })
})
