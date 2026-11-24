/*
 * What the tray and the window say about the library, as plain values.
 *
 * Nothing here reads anything: every function takes a `Status` and returns a
 * string, a number or a colour. That keeps the wording and the order of
 * precedence testable without a bridge, a window or a running daemon.
 */

import type { ConnectionProblem, SyncState } from '@siastorage/core/app'
import { filesWaitingToUpload, type Uploads } from '@siastorage/core/lib/uploadActivity'
import { terms } from './terms'

export type DomainState = 'absent' | 'starting' | 'mounted' | 'error' | 'unsupported'

/** `unknown` until the first read of the daemon's sync state has returned. */
export type SyncGate = SyncState['syncGateStatus'] | 'unknown'

export type Status = {
  /** Files only. A thumbnail is a row in the same table and is not counted. */
  fileCount: number
  /** Files on this Mac that have no copy on the network yet, uploading or waiting to. */
  filesNotUploaded: number
  /**
   * Older versions of files on this Mac with no copy on the network yet. A
   * save replaced them before they uploaded, and the uploader still sends
   * them. Not part of `fileCount` or `filesNotUploaded`.
   */
  olderVersionsNotUploaded: number
  folderCount: number
  libraryBytes: number
  uploads: Uploads
  /** The indexer's last answer was that the account has no storage left. */
  storageFull: boolean
  syncingDown: boolean
  /** 0..1. Sync-down reports a fraction rather than a count, so it has no total. */
  syncDownProgress: number
  syncingUp: boolean
  /**
   * Objects the current sync-up run has attempted, out of `syncUpTotal`. A
   * failed object is re-counted on the next pass, so this can pass the total
   * under sustained retries and every reader below clamps it.
   */
  syncUpDone: number
  syncUpTotal: number
  syncGate: SyncGate
  connected: boolean
  /** Why the daemon is not connected, as text, when it knows. */
  connectionError: string | null
  /** What kind of failure `connectionError` is. Null while connected or on the first attempt. */
  connectionProblem: ConnectionProblem | null
  indexerUrl: string
  domain: DomainState
  daemonReachable: boolean
  /**
   * False until the first read of the daemon and the Finder folder returns.
   * Until then `daemonReachable` and `domain` read as down and absent without
   * either being so.
   */
  shellKnown: boolean
  mountPath: string | null
  materializing: Materializing
}

/**
 * How far the OS shell has got through writing the library out. `passes` is
 * how many passes over the folders have finished since the daemon started.
 */
export type Materializing = { active: boolean; done: number; total: number; passes: number }

/** Never past the total, so a retry pass cannot read as finished or overflow. */
const syncUpDone = (s: Status): number => Math.min(s.syncUpDone, s.syncUpTotal)

/** Stops at 99: a pass that is still running has not finished, whatever it estimates. */
const percent = (fraction: number): string =>
  `${Math.min(99, Math.max(0, Math.floor(fraction * 100)))}%`

const files = (count: number): string =>
  `${count.toLocaleString()} ${count === 1 ? 'file' : 'files'}`

export const fileCountLabel = (s: Status): string => s.fileCount.toLocaleString()

export const folderCountLabel = (s: Status): string => s.folderCount.toLocaleString()

export const librarySizeLabel = (s: Status): string =>
  s.libraryBytes > 0 ? formatBytes(s.libraryBytes) : '-'

/** What the local cache holds. Null fields are still loading. */
export type LocalCache = {
  bytes: number | null
  /**
   * Size of the local copies with no copy on the network yet, trashed files
   * and older versions included. Eviction never removes these.
   */
  notUploadedBytes: number | null
}

export function localCacheLabel(cache: LocalCache): string {
  return cache.bytes === null ? '-' : formatBytes(cache.bytes)
}

/** One labelled figure under the On this Mac row. */
export type CacheLine = { id: string; label: string; value: string }

/**
 * Why the cache holds what it does, as labelled figures under the On this
 * Mac row: the copies with no backup, which eviction never removes, and the
 * backed-up rest, which is there because it was used within the hold time
 * and goes on a later pass. A file is used when it is saved, opened or read
 * for an upload, not only opened. Thumbnails of current files count in the
 * rest, though eviction keeps them. A part that is empty is left out.
 */
export function localCacheBreakdown(cache: LocalCache): CacheLine[] {
  const { bytes, notUploadedBytes } = cache
  if (bytes === null || notUploadedBytes === null) return []
  // The two sizes are read at different moments.
  const kept = Math.min(notUploadedBytes, bytes)
  const lines: CacheLine[] = []
  if (kept > 0) {
    lines.push({ id: 'cache-not-backed-up', label: 'Not backed up', value: formatBytes(kept) })
  }
  if (bytes > kept) {
    lines.push({
      id: 'cache-recently-used',
      label: 'Recently used',
      value: formatBytes(bytes - kept),
    })
  }
  return lines
}

// Host only, and never an echo when that fails: a custom indexer URL can carry
// credentials and a path, and echoing is what would show them.
function indexerHost(s: Status): string | null {
  try {
    return new URL(s.indexerUrl).host || null
  } catch {
    return null
  }
}

export const indexerLabel = (s: Status): string => indexerHost(s) ?? 'Custom indexer'

export function mountLabel(s: Status): string {
  switch (s.domain) {
    case 'mounted':
      return 'Mounted'
    case 'starting':
      return 'Mounting…'
    case 'error':
      return 'Unavailable'
    case 'unsupported':
      return 'Not in this build'
    default:
      return 'Not mounted'
  }
}

/**
 * The one thing worth saying, chosen once.
 *
 * The headline, the value beside it, the line under it, the ring and the dot
 * all read this, so they cannot end up describing different things. Problems
 * outrank progress: a transfer running over a broken mount is still a broken
 * mount. Among progress, a file moving outranks metadata, and metadata
 * outranks the pass macOS makes over a library that already works.
 */
type Condition =
  | 'checking'
  | 'daemon-down'
  | 'connecting'
  | 'unreachable'
  | 'no-account'
  | 'key-refused'
  | 'not-connected'
  | 'mount-error'
  | 'mount-absent'
  | 'uploading'
  | 'queued'
  | 'storage-full'
  | 'upload-failed'
  | 'syncing-down'
  | 'syncing-up'
  | 'mounting'
  | 'preparing'
  | 'ok'

// The daemon raises the gate to pending as it connects after a sign-in, before
// sync-down has fetched anything. An empty account's first pass fetches
// nothing and never sets isSyncingDown, so the gate is the only sign that
// first sync is running.
function syncingDown(s: Status): boolean {
  return s.syncingDown || s.syncGate === 'pending' || s.syncGate === 'active'
}

const notUploaded = (s: Status): number => s.filesNotUploaded + s.olderVersionsNotUploaded

const waiting = (s: Status): number => filesWaitingToUpload(s.uploads, notUploaded(s))

/**
 * Which of the ways of not being connected holds. `connecting` and
 * `unreachable` are still trying, and the rest wait for the user. A reason
 * with no kind is a daemon from a build that sends no kind.
 */
type Disconnected = 'connecting' | 'unreachable' | 'no-account' | 'key-refused' | 'not-connected'

function disconnected(s: Status): Disconnected {
  switch (s.connectionProblem) {
    case 'unreachable':
    case 'no-account':
    case 'key-refused':
      return s.connectionProblem
    case 'no-client':
      return 'not-connected'
    default:
      return s.connectionError ? 'not-connected' : 'connecting'
  }
}

function condition(s: Status): Condition {
  if (!s.shellKnown) return 'checking'
  if (!s.daemonReachable) return 'daemon-down'
  if (!s.connected) return disconnected(s)
  if (s.domain === 'error') return 'mount-error'
  // The folder was there and is gone, or was never added. `unsupported` is
  // not here: a build that cannot mount has nothing wrong with it.
  if (s.domain === 'absent') return 'mount-absent'
  // A batch packed before the account filled counts as active, and stays
  // unsent until there is room, so it is held as much as a queued file.
  if (s.storageFull && (waiting(s) > 0 || s.uploads.queued > 0 || s.uploads.active > 0)) {
    return 'storage-full'
  }
  if (s.uploads.active > 0) return 'uploading'
  // A failed entry can outlive its file's need to upload, so it counts only
  // while the library still has files waiting.
  if (s.uploads.failedFiles > 0 && notUploaded(s) > 0) return 'upload-failed'
  if (s.uploads.queued > 0 || waiting(s) > 0) return 'queued'
  if (syncingDown(s)) return 'syncing-down'
  if (s.syncingUp) return 'syncing-up'
  if (s.domain === 'starting') return 'mounting'
  if (s.materializing.active) return 'preparing'
  return 'ok'
}

/** Accent means in flight, which the dot animates on, so a steady state stays quiet. */
export function indicator(s: Status): 'red' | 'orange' | 'green' | 'accent' {
  switch (condition(s)) {
    case 'daemon-down':
    case 'no-account':
    case 'key-refused':
    case 'not-connected':
    case 'mount-error':
    case 'mount-absent':
    case 'storage-full':
      return 'red'
    // Orange is still trying.
    case 'connecting':
    case 'unreachable':
    case 'upload-failed':
      return 'orange'
    case 'ok':
      return 'green'
    default:
      return 'accent'
  }
}

/** With nothing but thumbnails moving there is no file count to give, so the verb stands alone. */
const withFiles = (verb: string, count: number): string =>
  count > 0 ? `${verb} ${files(count)}` : verb

/**
 * Progress counts shard bytes already uploaded, so it is zero for as long as a
 * batch is still being packed, and the uploader holds a batch open for more
 * files before it sends it. Naming that stretch keeps it from reading as an
 * upload stuck at 0%.
 */
const inFlight = (s: Status): string =>
  withFiles(s.uploads.progress > 0 ? 'Uploading' : 'Preparing', s.uploads.activeFiles)

export function activity(s: Status): string {
  switch (condition(s)) {
    case 'checking':
      return 'Checking status'
    case 'daemon-down':
      return 'Not running'
    case 'connecting':
      return 'Connecting to indexer'
    case 'unreachable':
      return "Can't reach indexer"
    case 'no-account':
      return 'Not signed in'
    case 'key-refused':
      return 'Indexer refused sign-in'
    case 'not-connected':
      return 'Indexer not connected'
    case 'mount-error':
    case 'mount-absent':
      return `${terms.fileManager} folder not connected`
    case 'uploading':
      return inFlight(s)
    case 'queued':
      return withFiles('Waiting to upload', waiting(s))
    case 'storage-full':
      return 'Storage full'
    case 'upload-failed':
      return `${files(s.uploads.failedFiles)} could not upload`
    case 'syncing-down':
      return 'Syncing encrypted metadata'
    case 'syncing-up':
      return 'Updating encrypted metadata'
    case 'mounting':
      return `Adding ${terms.fileManager} folder`
    case 'preparing':
      return 'Preparing folders'
    case 'ok':
      return 'Up to date'
  }
}

/** The short value beside the headline: how far along, or how much. */
export function activityHint(s: Status): string {
  switch (condition(s)) {
    case 'uploading': {
      if (s.uploads.progress <= 0) return ''
      const size = s.uploads.activeFileBytes
      return size > 0
        ? `${percent(s.uploads.progress)} · ${formatBytes(size)}`
        : percent(s.uploads.progress)
    }
    case 'syncing-down':
      return s.syncDownProgress > 0 ? percent(s.syncDownProgress) : ''
    case 'syncing-up':
      return s.syncUpTotal > 0 ? `${syncUpDone(s)} of ${s.syncUpTotal}` : ''
    case 'preparing':
      return foldersWritten(s)
    default:
      return ''
  }
}

/**
 * The count is what the system has written out, not what it has been asked
 * for, so it only ever moves forwards.
 */
function foldersWritten(s: Status): string {
  const { done, total } = s.materializing
  return total > 0 ? `${done} of ${total}` : String(done)
}

/** A short second line, for a state that has stopped and needs its reason seen. */
export function activityDetail(s: Status): string | null {
  switch (condition(s)) {
    case 'daemon-down':
      return 'The background service has stopped'
    case 'unreachable':
      return 'Sia Storage will keep trying'
    case 'key-refused':
      return `${indexerHost(s) ?? 'The indexer'} refused this ${terms.computer}'s sign-in`
    case 'not-connected':
      return s.connectionError
    case 'mount-error':
      return 'macOS could not add the folder'
    case 'mount-absent':
      return `The folder is not in ${terms.fileManager}`
    // The library's count, since every save of one document while full is a
    // version of its own in the uploader's queue.
    case 'storage-full':
      return s.filesNotUploaded > 0 ? `${files(s.filesNotUploaded)} waiting to upload` : null
    case 'upload-failed':
      return 'Sia Storage will try again'
    default:
      return null
  }
}

/**
 * What the status means, at the length a tooltip has room for: what is going
 * on, and for a problem, what to do about it.
 */
export function activityHelp(s: Status): string {
  const host = indexerHost(s) ?? 'the indexer'
  switch (condition(s)) {
    case 'checking':
      return `Asking the background service and ${terms.fileManager} how things stand.`
    case 'daemon-down':
      return "Sia Storage's background service is not answering, so nothing is syncing. Open Logs from the More menu for the reason, or quit and reopen the app."
    case 'connecting':
      return `Reaching ${host}.`
    case 'unreachable':
      return `Sia Storage cannot reach ${host}, so nothing is syncing. This ${terms.computer} may be offline. It keeps trying, waiting longer after each attempt.`
    case 'no-account':
      return `This ${terms.computer} is not signed in to an account. Open Sia Storage to sign in.`
    // The indexer gives the same answer for a key it no longer accepts and for
    // a request signed by a clock that is off, so the fix that loses nothing
    // comes first.
    case 'key-refused':
      return `${host} refused this ${terms.computer}'s sign-in. Check that the date and time on this ${terms.computer} are right, then quit and reopen the app. If it is still refused, this ${terms.computer}'s access may have been removed from your account. Then choose Sign Out… from the More menu and sign in again, which deletes files still waiting to upload.`
    case 'not-connected':
      return `Sia Storage could not connect to ${host}, so nothing is syncing. Open Logs from the More menu for the reason, or quit and reopen the app.`
    case 'mount-error':
    case 'mount-absent':
      return `The Sia Storage folder is not in ${terms.fileManager}. Quit and reopen the app to add it again.`
    case 'uploading':
      return `Files are packed together and encrypted on this ${terms.computer}, then sent to storage providers.`
    case 'queued':
      return 'These files upload once the ones ahead of them have.'
    case 'storage-full':
      return `Your account has no storage left, so files on this ${terms.computer} stay here until it has room. They upload on their own once it does.`
    case 'upload-failed':
      return 'Sia Storage tries each file again, waiting longer after each failure. Open Logs from the More menu for the reason.'
    case 'syncing-down':
      return 'Fetching the names, folders and details of your files. They are encrypted, and only your devices can read them.'
    case 'syncing-up':
      return 'Sending changes to names, folders and details, encrypted.'
    case 'mounting':
      return `Adding the Sia Storage folder to ${terms.fileManager}.`
    case 'preparing':
      return 'macOS is listing your folders, so that they open without a wait.'
    case 'ok':
      return 'Nothing is waiting to upload or sync.'
  }
}

/** 0..1 for the status ring, or null when the state has no measure of how far it is. */
export function activityProgress(s: Status): number | null {
  switch (condition(s)) {
    case 'uploading':
      // Progress counts bytes sent to hosts, so it is 0 while the card says
      // "Preparing", and the ring spins rather than sit empty.
      return s.uploads.progress > 0 ? s.uploads.progress : null
    case 'syncing-down':
      return s.syncDownProgress
    case 'syncing-up':
      return s.syncUpTotal > 0 ? syncUpDone(s) / s.syncUpTotal : null
    case 'preparing':
      return s.materializing.total > 0 ? s.materializing.done / s.materializing.total : null
    default:
      return null
  }
}

/** Whether something is under way, which is what the trailing dots animate on. */
export const working = (s: Status): boolean => {
  const c = condition(s)
  return indicator(s) === 'accent' || c === 'connecting' || c === 'unreachable'
}

/**
 * How much of the library has a copy on the network. `done` is every file
 * uploaded, which is also what an empty library is.
 */
export function uploadsRow(s: Status): { done: boolean; label: string } {
  // Read at different moments, so the count not uploaded can briefly pass the total.
  const notUploaded = Math.min(s.filesNotUploaded, s.fileCount)
  if (notUploaded === 0) return { done: true, label: 'All files uploaded' }
  return {
    done: false,
    label: `${(s.fileCount - notUploaded).toLocaleString()} of ${s.fileCount.toLocaleString()}`,
  }
}

export function metadataLabel(s: Status): string {
  if (!s.daemonReachable || !s.connected) return 'Paused'
  if (syncingDown(s)) {
    return s.syncDownProgress > 0 ? `Syncing ${percent(s.syncDownProgress)}` : 'Syncing'
  }
  if (s.syncingUp) {
    return s.syncUpTotal > 0 ? `Updating ${syncUpDone(s)} of ${s.syncUpTotal}` : 'Updating'
  }
  return 'Up to date'
}

export function connectionLabel(s: Status): string {
  if (s.shellKnown && !s.daemonReachable) return 'Not running'
  if (s.connected) return 'Connected'
  switch (disconnected(s)) {
    case 'connecting':
      return 'Connecting'
    case 'unreachable':
      return "Can't reach"
    case 'no-account':
      return 'Not signed in'
    case 'key-refused':
      return 'Refused'
    case 'not-connected':
      return 'Not connected'
  }
}

export type StepState = 'waiting' | 'active' | 'done' | 'failed' | 'skipped'

export type SetupStep = {
  id: 'account' | 'finder' | 'metadata' | 'folders'
  label: string
  state: StepState
  /** A count or a percentage, shown beside the label. */
  hint: string
  /** Why a step failed, shown under the label. */
  detail: string | null
  /** 0..1 while the step can say how far it is, otherwise null. */
  progress: number | null
}

function accountStep(s: Status): SetupStep {
  const host = indexerHost(s) ?? 'the indexer'
  const step = { id: 'account' as const, hint: '', detail: null, progress: null }
  if (!s.shellKnown) return { ...step, label: `Connecting to ${host}`, state: 'active' }
  if (!s.daemonReachable) {
    return {
      ...step,
      label: `Connecting to ${host}`,
      state: 'failed',
      detail: 'Sia Storage is not running. Quit and reopen the app.',
    }
  }
  if (s.connected) return { ...step, label: `Connected to ${host}`, state: 'done' }
  const failed = (detail: string | null) =>
    ({ ...step, label: `Connecting to ${host}`, state: 'failed', detail }) as const
  switch (disconnected(s)) {
    case 'connecting':
      return { ...step, label: `Connecting to ${host}`, state: 'active' }
    // Still trying, so not a failure: a sign-in made while offline lands here.
    case 'unreachable':
      return { ...step, label: `Waiting to reach ${host}`, state: 'active' }
    case 'no-account':
      return failed(`No account on this ${terms.computer}`)
    case 'key-refused':
      return failed(`${host} refused this ${terms.computer}'s sign-in`)
    case 'not-connected':
      return failed(s.connectionError)
  }
}

function finderStep(s: Status, finderName: string): SetupStep {
  const step = { id: 'finder' as const, hint: '', detail: null, progress: null }
  switch (s.domain) {
    // Nothing failed: a run from source has no signed helper to register with.
    case 'unsupported':
      return {
        ...step,
        label: `${terms.fileManager} folder`,
        state: 'skipped',
        hint: mountLabel(s),
      }
    case 'mounted':
      return { ...step, label: `Added ${finderName} to ${terms.fileManager}`, state: 'done' }
    case 'error':
      return {
        ...step,
        label: `Adding ${finderName} to ${terms.fileManager}`,
        state: 'failed',
        detail: 'The folder could not be registered with macOS',
      }
    default:
      return { ...step, label: `Adding ${finderName} to ${terms.fileManager}`, state: 'active' }
  }
}

/**
 * The first sync is over once the daemon has dismissed the gate it raised at
 * sign-in. `idle` is a daemon that never raised one, which is one restarted
 * since, and there `isSyncingDown` is all there is to go on.
 */
const firstSyncOver = (s: Status): boolean =>
  s.syncGate === 'dismissed' || (s.syncGate === 'idle' && !s.syncingDown)

function metadataStep(s: Status): SetupStep {
  const step = { id: 'metadata' as const, hint: '', detail: null, progress: null }
  if (!s.daemonReachable || !s.connected) {
    return { ...step, label: 'Syncing encrypted metadata', state: 'waiting' }
  }
  if (firstSyncOver(s)) {
    return {
      ...step,
      label: 'Synced encrypted metadata',
      state: 'done',
      hint: s.fileCount > 0 ? files(s.fileCount) : 'No files yet',
    }
  }
  return {
    ...step,
    label: 'Syncing encrypted metadata',
    state: 'active',
    hint: s.syncingDown && s.syncDownProgress > 0 ? percent(s.syncDownProgress) : '',
    progress: s.syncingDown ? s.syncDownProgress : null,
  }
}

/**
 * The extension starts its pass over the folders some time after the sync that
 * brought them, and says nothing until it does, so a library with folders and
 * no finished pass is still waiting on one. The folder count cannot stand in
 * for that: a pass can finish before the system has listed a single folder.
 */
function foldersStep(s: Status, earlier: SetupStep[], overdue: boolean): SetupStep {
  const step = { id: 'folders' as const, hint: '', detail: null, progress: null }
  if (earlier.some((before) => before.state !== 'done')) {
    return { ...step, label: 'Preparing folders', state: 'waiting' }
  }
  const { active, done, total, passes } = s.materializing
  if (!active && (total === 0 || passes > 0)) {
    return { ...step, label: `Folders ready in ${terms.fileManager}`, state: 'done' }
  }
  // The pass is a head start and nothing depends on it: a folder the system
  // has not written out is written when it is first opened. So a pass that
  // never starts ends the wait rather than leaving setup spinning on it.
  if (!active && overdue) {
    return { ...step, label: 'Folders load as you open them', state: 'skipped' }
  }
  return {
    ...step,
    label: 'Preparing folders',
    state: 'active',
    hint: active ? foldersWritten(s) : '',
    progress: active && total > 0 ? done / total : null,
  }
}

/**
 * What sign-in still has to do before the library is usable, in the order it
 * is shown. `foldersOverdue` is the caller's clock saying the folder pass has
 * had long enough to start.
 */
export function setupSteps(
  s: Status,
  finderName: string,
  opts: { foldersOverdue?: boolean } = {},
): SetupStep[] {
  const steps = [accountStep(s), finderStep(s, finderName), metadataStep(s)]
  // With no Finder folder in the build there are no folders to write out.
  if (s.domain === 'unsupported') return steps
  return [...steps, foldersStep(s, steps, opts.foldersOverdue === true)]
}

/** Whether setup is waiting on a folder pass that has not begun. */
export const awaitingFolderPass = (s: Status, steps: SetupStep[]): boolean =>
  steps.some((step) => step.id === 'folders' && step.state === 'active') && !s.materializing.active

export const setupFinished = (steps: SetupStep[]): boolean =>
  steps.every((step) => step.state === 'done' || step.state === 'skipped')

export const setupFailed = (steps: SetupStep[]): boolean =>
  steps.some((step) => step.state === 'failed')

/** Powers of 1000, which is what Finder counts in. */
export function formatBytes(bytes: number): string {
  const units = ['kB', 'MB', 'GB', 'TB']
  if (bytes < 1000) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`
  let value = bytes / 1000
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/** Bits per second, which is how a connection's speed is quoted. */
export function formatBitrate(bytesPerSecond: number): string {
  const units = ['bps', 'Kbps', 'Mbps', 'Gbps']
  let value = bytesPerSecond * 8
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit]}`
}
