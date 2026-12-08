/*
 * The library the Finder, File Explorer and phone mocks all show. One list for
 * all three, so the same folders and files appear in each, which is what they
 * are there to say about the real ones.
 */

/** A moment on the day `daysAgo` before today, so that today's entries are dated today. */
export type MockTime = { daysAgo: number; hour: number; minute: number }

export type MockFolder = {
  name: string
  files: number
  folders: number
  modified: string
  /** The same moment as `modified`, for a mock that formats it the way the system does. */
  at: MockTime
}

export type MockFile = {
  name: string
  /** As Finder's Kind column words it. */
  kind: string
  /** As File Explorer's Type column words it, for a PC with no app claiming the type. */
  type: string
  size: string
  /** File Explorer's Size column, which counts in KB of 1024 bytes, rounded up, where Finder counts in 1000s. */
  kb: number
  modified: string
  at: MockTime
  /** Whether its bytes are on this computer, or still to be downloaded when it is opened. */
  downloaded: boolean
}

export const FOLDERS: MockFolder[] = [
  {
    name: 'Documents',
    files: 12,
    folders: 0,
    modified: 'Today at 9:12 AM',
    at: { daysAgo: 0, hour: 9, minute: 12 },
  },
  {
    name: 'Photos',
    files: 248,
    folders: 3,
    modified: 'Yesterday at 6:40 PM',
    at: { daysAgo: 1, hour: 18, minute: 40 },
  },
  {
    name: 'Trips',
    files: 36,
    folders: 0,
    modified: 'Yesterday at 2:05 PM',
    at: { daysAgo: 1, hour: 14, minute: 5 },
  },
]

/** Files at the top level. The phone lists these together as "No folder". */
export const FILES: MockFile[] = [
  {
    name: 'Birthday.mov',
    kind: 'QuickTime movie',
    type: 'MOV File',
    size: '412 MB',
    kb: 402_344,
    modified: 'Today at 8:31 AM',
    at: { daysAgo: 0, hour: 8, minute: 31 },
    downloaded: false,
  },
  {
    name: 'Budget.xlsx',
    kind: 'Spreadsheet',
    type: 'XLSX File',
    size: '88 KB',
    kb: 86,
    modified: 'Today at 9:02 AM',
    at: { daysAgo: 0, hour: 9, minute: 2 },
    downloaded: true,
  },
  {
    name: 'Lease 2026.pdf',
    kind: 'PDF document',
    type: 'PDF File',
    size: '340 KB',
    kb: 333,
    modified: 'Yesterday at 11:17 AM',
    at: { daysAgo: 1, hour: 11, minute: 17 },
    downloaded: false,
  },
  {
    name: 'Passport.jpg',
    kind: 'JPEG image',
    type: 'JPG File',
    size: '2.1 MB',
    kb: 2_051,
    modified: 'Yesterday at 10:48 AM',
    at: { daysAgo: 1, hour: 10, minute: 48 },
    downloaded: false,
  },
]
