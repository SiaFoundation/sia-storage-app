/*
 * The dates and times the File Explorer mock shows, formatted for the
 * language the app runs in, which Electron takes from the system: a short
 * date and a short time with a space between, as File Explorer's list shows
 * them, "6/9/2026 9:12 AM" in US English and "09/06/2026 18:40" in British.
 * Intl's own date-and-time style puts a comma between the two, which File
 * Explorer does not.
 */

import type { MockTime } from './library'

/** The mock's clock reads 9:41 AM today, after every entry in the library. */
export const CLOCK: MockTime = { daysAgo: 0, hour: 9, minute: 41 }

export function mockDate(at: MockTime, today: Date): Date {
  return new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - at.daysAgo,
    at.hour,
    at.minute,
  )
}

/** The date alone, with the year in full, as the clock's second line and the list show it. */
export function shortDate(date: Date, locale?: string): string {
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).format(date)
}

export function shortTime(date: Date, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(date)
}

/** File Explorer's Date modified column. */
export function modifiedStamp(at: MockTime, today: Date, locale?: string): string {
  const date = mockDate(at, today)
  return `${shortDate(date, locale)} ${shortTime(date, locale)}`
}
