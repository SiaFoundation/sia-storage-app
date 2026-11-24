import { describe, expect, it } from 'bun:test'
import { NO_UPLOADS, type Uploads } from '@siastorage/core/lib/uploadActivity'
import {
  activity,
  activityDetail,
  activityHelp,
  activityHint,
  activityProgress,
  awaitingFolderPass,
  connectionLabel,
  formatBitrate,
  formatBytes,
  indexerLabel,
  localCacheBreakdown,
  localCacheLabel,
  indicator,
  metadataLabel,
  mountLabel,
  setupFailed,
  setupFinished,
  setupSteps,
  type LocalCache,
  type Status,
  uploadsRow,
  working,
} from './model'

/** A healthy, idle library. Each test changes only what it is about. */
function status(over: Partial<Status> = {}): Status {
  return {
    fileCount: 10,
    filesNotUploaded: 0,
    olderVersionsNotUploaded: 0,
    folderCount: 2,
    libraryBytes: 1000,
    uploads: NO_UPLOADS,
    storageFull: false,
    syncingDown: false,
    syncDownProgress: 0,
    syncingUp: false,
    syncUpDone: 0,
    syncUpTotal: 0,
    syncGate: 'idle',
    connected: true,
    connectionError: null,
    connectionProblem: null,
    indexerUrl: 'https://sia.storage',
    domain: 'mounted',
    daemonReachable: true,
    shellKnown: true,
    mountPath: '/mount',
    materializing: { active: false, done: 0, total: 0, passes: 0 },
    ...over,
  }
}

const uploads = (over: Partial<Uploads>): Uploads => ({ ...NO_UPLOADS, ...over })

describe('what the status line says', () => {
  it('says the library is up to date when nothing is happening', () => {
    expect(activity(status())).toBe('Up to date')
    expect(activityHint(status())).toBe('')
    expect(activityDetail(status())).toBeNull()
    expect(activityProgress(status())).toBeNull()
    expect(indicator(status())).toBe('green')
    expect(working(status())).toBe(false)
  })

  it('names the files being uploaded, how far along and how big', () => {
    const s = status({
      uploads: uploads({
        active: 3,
        activeFiles: 2,
        activeFileBytes: 1_900_000_000,
        progress: 0.62,
      }),
    })

    expect(activity(s)).toBe('Uploading 2 files')
    expect(activityHint(s)).toBe('62% · 1.9 GB')
    expect(activityProgress(s)).toBe(0.62)
    expect(indicator(s)).toBe('accent')
    expect(working(s)).toBe(true)
  })

  // The uploader holds a batch open for more files before it sends anything,
  // and that wait is not an upload at 0%.
  it('says preparing until the first bytes have gone', () => {
    const s = status({ uploads: uploads({ active: 1, activeFiles: 1, activeFileBytes: 500 }) })

    expect(activity(s)).toBe('Preparing 1 file')
    expect(activityHint(s)).toBe('')
    expect(activityProgress(s)).toBeNull()
  })

  it('gives no file count while only thumbnails are uploading', () => {
    const s = status({ uploads: uploads({ active: 2, progress: 0.5 }) })

    expect(activity(s)).toBe('Uploading')
    expect(activityHint(s)).toBe('50%')
  })

  it('says files are waiting when none has been picked up yet', () => {
    const s = status({ uploads: uploads({ queued: 4, queuedFiles: 4 }) })

    expect(activity(s)).toBe('Waiting to upload 4 files')
    expect(activityProgress(s)).toBeNull()
  })

  it('says files are waiting when the library has files with no copy on the network that the uploader has not picked up', () => {
    const s = status({ filesNotUploaded: 3 })

    expect(activity(s)).toBe('Waiting to upload 3 files')
    expect(indicator(s)).toBe('accent')
  })

  it("names the files being sent ahead of those waiting, and counts the library's waiting files over the queued ones", () => {
    const s = status({
      filesNotUploaded: 5,
      uploads: uploads({ active: 2, activeFiles: 2, progress: 0.5 }),
    })

    expect(activity(s)).toBe('Uploading 2 files')
    expect(
      activity(status({ filesNotUploaded: 5, uploads: uploads({ queued: 1, queuedFiles: 1 }) })),
    ).toBe('Waiting to upload 5 files')
  })

  it("says storage is full in red, with the library's files not uploaded, ahead of an upload that cannot finish", () => {
    const s = status({
      storageFull: true,
      filesNotUploaded: 4,
      uploads: uploads({ active: 1, activeFiles: 1, queued: 6, queuedFiles: 6 }),
    })

    expect(activity(s)).toBe('Storage full')
    expect(activityDetail(s)).toBe('4 files waiting to upload')
    expect(indicator(s)).toBe('red')
  })

  it('says storage is full when only thumbnails are queued', () => {
    const s = status({ storageFull: true, uploads: uploads({ queued: 2 }) })

    expect(activity(s)).toBe('Storage full')
    expect(activityDetail(s)).toBeNull()
  })

  it('says storage is full when the only file held is in a batch packed before the account filled', () => {
    const s = status({
      storageFull: true,
      filesNotUploaded: 1,
      uploads: uploads({ active: 1, activeFiles: 1 }),
    })

    expect(activity(s)).toBe('Storage full')
  })

  it('says nothing about a full account when no file is waiting on it', () => {
    expect(activity(status({ storageFull: true }))).toBe('Up to date')
  })

  it('names the files that failed in orange once nothing else is uploading', () => {
    const s = status({ filesNotUploaded: 2, uploads: uploads({ failedFiles: 2 }) })

    expect(activity(s)).toBe('2 files could not upload')
    expect(activityDetail(s)).toBe('Sia Storage will try again')
    expect(indicator(s)).toBe('orange')
    expect(
      activity(status({ uploads: uploads({ failedFiles: 1, active: 1, activeFiles: 1 }) })),
    ).toBe('Preparing 1 file')
  })

  it('ignores a failed entry once the library has no file left to upload', () => {
    expect(activity(status({ uploads: uploads({ failedFiles: 1 }) }))).toBe('Up to date')
  })

  it('says an older version that failed could not upload, while every current file has', () => {
    const s = status({ olderVersionsNotUploaded: 1, uploads: uploads({ failedFiles: 1 }) })

    expect(activity(s)).toBe('1 file could not upload')
    expect(uploadsRow(s)).toEqual({ done: true, label: 'All files uploaded' })
  })

  it('counts an older version still to upload as waiting', () => {
    expect(activity(status({ olderVersionsNotUploaded: 2 }))).toBe('Waiting to upload 2 files')
  })

  it('calls a sync-down a metadata sync, not a download', () => {
    const s = status({ syncingDown: true, syncDownProgress: 0.42 })

    expect(activity(s)).toBe('Syncing encrypted metadata')
    expect(activityHint(s)).toBe('42%')
    expect(activityProgress(s)).toBe(0.42)
  })

  it('calls a sync-up a metadata update, not an upload', () => {
    const s = status({ syncingUp: true, syncUpDone: 12, syncUpTotal: 40 })

    expect(activity(s)).toBe('Updating encrypted metadata')
    expect(activityHint(s)).toBe('12 of 40')
    expect(activityProgress(s)).toBe(0.3)
  })

  it('never shows a sync that is still running as 100%', () => {
    expect(activityHint(status({ syncingDown: true, syncDownProgress: 1 }))).toBe('99%')
  })

  it('counts the folders macOS has read while it is reading them', () => {
    const s = status({ materializing: { active: true, done: 3, total: 20, passes: 0 } })

    expect(activity(s)).toBe('Preparing folders')
    expect(activityHint(s)).toBe('3 of 20')
    expect(indicator(s)).toBe('accent')
  })

  it('drops the folder total when the library reports none', () => {
    const s = status({ materializing: { active: true, done: 3, total: 0, passes: 0 } })

    expect(activityHint(s)).toBe('3')
    expect(activityProgress(s)).toBeNull()
  })

  it('says nothing about preparing once it has stopped', () => {
    const s = status({ materializing: { active: false, done: 20, total: 20, passes: 1 } })

    expect(activity(s)).toBe('Up to date')
  })

  it('names each way of not being connected, in orange while it keeps trying and red once it needs the user', () => {
    const disconnected = (over: Partial<Status>) => {
      const s = status({ connected: false, ...over })
      return [activity(s), activityDetail(s), indicator(s), working(s), connectionLabel(s)]
    }
    const unreachable = { connectionError: 'Could not reach sia.storage' }

    expect(disconnected({})).toEqual(['Connecting to indexer', null, 'orange', true, 'Connecting'])
    expect(disconnected({ ...unreachable, connectionProblem: 'unreachable' })).toEqual([
      "Can't reach indexer",
      'Sia Storage will keep trying',
      'orange',
      true,
      "Can't reach",
    ])
    expect(
      disconnected({
        connectionError: 'No account on this device',
        connectionProblem: 'no-account',
      }),
    ).toEqual(['Not signed in', null, 'red', false, 'Not signed in'])
    expect(
      disconnected({
        connectionError: "sia.storage refused this device's sign-in",
        connectionProblem: 'key-refused',
      }),
    ).toEqual([
      'Indexer refused sign-in',
      "sia.storage refused this Mac's sign-in",
      'red',
      false,
      'Refused',
    ])
    expect(
      disconnected({
        connectionError: 'The indexer connection produced no client',
        connectionProblem: 'no-client',
      }),
    ).toEqual([
      'Indexer not connected',
      'The indexer connection produced no client',
      'red',
      false,
      'Not connected',
    ])
  })

  it('reads a reason with no kind, from a daemon that sends none, as not connected', () => {
    const s = status({ connected: false, connectionError: 'Could not reach sia.storage' })

    expect(activity(s)).toBe('Indexer not connected')
    expect(activityDetail(s)).toBe('Could not reach sia.storage')
    expect(indicator(s)).toBe('red')
  })
})

/*
 * The headline, the value beside it, the ring and the dot all read one
 * decision, so they cannot describe different things at once.
 */
describe('what the status line says when pointed at', () => {
  it('names the host it cannot reach and says it keeps trying', () => {
    const s = status({
      connected: false,
      connectionError: 'Could not reach sia.storage',
      connectionProblem: 'unreachable',
    })

    expect(activityHelp(s)).toBe(
      'Sia Storage cannot reach sia.storage, so nothing is syncing. This Mac may be offline. It keeps trying, waiting longer after each attempt.',
    )
  })

  it('says to sign in again when the indexer refuses this Mac', () => {
    const s = status({ connected: false, connectionError: 'x', connectionProblem: 'key-refused' })

    expect(activityHelp(s)).toBe(
      "sia.storage refused this Mac's sign-in. Check that the date and time on this Mac are right, then quit and reopen the app. If it is still refused, this Mac's access may have been removed from your account. Then choose Sign Out… from the More menu and sign in again, which deletes files still waiting to upload.",
    )
  })

  it('never echoes an indexer URL it could not parse', () => {
    const s = status({
      connected: false,
      connectionError: 'no',
      connectionProblem: 'unreachable',
      indexerUrl: 'user:pw@nowhere',
    })

    expect(activityHelp(s)).toContain('cannot reach the indexer,')
    expect(activityHelp(s)).not.toContain('pw')
  })

  it('has something to say for a library with nothing wrong', () => {
    expect(activityHelp(status())).toBe('Nothing is waiting to upload or sync.')
  })
})

describe('which state the status line picks when several hold', () => {
  it('reports an upload ahead of a metadata sync', () => {
    const s = status({
      uploads: uploads({ active: 1, activeFiles: 1, progress: 0.5 }),
      syncingDown: true,
    })

    expect(activity(s)).toBe('Uploading 1 file')
  })

  it('reports a sync-down ahead of a sync-up', () => {
    const s = status({ syncingDown: true, syncingUp: true, syncUpTotal: 4 })

    expect(activity(s)).toBe('Syncing encrypted metadata')
  })

  it('reports a metadata sync ahead of the folders being read', () => {
    const s = status({
      syncingUp: true,
      syncUpTotal: 2,
      materializing: { active: true, done: 3, total: 20, passes: 0 },
    })

    expect(activity(s)).toBe('Updating encrypted metadata')
  })

  it('reports a broken mount ahead of an upload', () => {
    const s = status({ domain: 'error', uploads: uploads({ active: 1, activeFiles: 1 }) })

    expect(activity(s)).toBe('Finder folder not connected')
    expect(activityDetail(s)).toBe('macOS could not add the folder')
    expect(indicator(s)).toBe('red')
  })

  it('reports a Finder folder that is gone, and one still being added', () => {
    const gone = status({ domain: 'absent' })
    const adding = status({ domain: 'starting' })

    expect(activity(gone)).toBe('Finder folder not connected')
    expect(activityDetail(gone)).toBe('The folder is not in Finder')
    expect(indicator(gone)).toBe('red')
    expect(working(gone)).toBe(false)

    expect(activity(adding)).toBe('Adding Finder folder')
    expect(indicator(adding)).toBe('accent')
    expect(working(adding)).toBe(true)
  })

  it('finds nothing wrong with a build that has no Finder folder', () => {
    expect(activity(status({ domain: 'unsupported' }))).toBe('Up to date')
  })

  it('reports a missing daemon ahead of everything else', () => {
    const s = status({
      daemonReachable: false,
      connected: false,
      domain: 'error',
      materializing: { active: true, done: 3, total: 20, passes: 0 },
    })

    expect(activity(s)).toBe('Not running')
  })

  it('reports neither a stopped daemon nor a missing folder before the first read of them returns', () => {
    const s = status({ shellKnown: false, daemonReachable: false, domain: 'absent' })

    expect(activity(s)).toBe('Checking status')
    expect(activityDetail(s)).toBeNull()
    expect(indicator(s)).toBe('accent')
    expect(connectionLabel(s)).toBe('Connected')
  })
})

/*
 * `syncUpDone` counts objects attempted, not rows cleared, so a failed object
 * is counted again on the next pass and the count passes the total.
 */
describe('a sync-up whose retries pass the total', () => {
  const retrying = status({ syncingUp: true, syncUpTotal: 10, syncUpDone: 12 })

  it('still reads as updating', () => {
    expect(activity(retrying)).toBe('Updating encrypted metadata')
    expect(indicator(retrying)).toBe('accent')
  })

  it('never shows more done than there are', () => {
    expect(activityHint(retrying)).toBe('10 of 10')
    expect(metadataLabel(retrying)).toBe('Updating 10 of 10')
  })

  it('never fills the ring past full', () => {
    expect(activityProgress(retrying)).toBe(1)
  })
})

describe('the rows the window adds', () => {
  it('marks the library uploaded when no file is waiting, and counts when some are', () => {
    expect(uploadsRow(status())).toEqual({ done: true, label: 'All files uploaded' })
    expect(uploadsRow(status({ fileCount: 5, filesNotUploaded: 1 }))).toEqual({
      done: false,
      label: '4 of 5',
    })
  })

  it('counts an empty library as uploaded', () => {
    expect(uploadsRow(status({ fileCount: 0 })).done).toBe(true)
  })

  // The two counts are read separately, so one can be a moment ahead.
  it('never counts more files waiting than there are', () => {
    expect(uploadsRow(status({ fileCount: 2, filesNotUploaded: 3 })).label).toBe('0 of 2')
  })

  it('says where metadata sync stands', () => {
    expect(metadataLabel(status())).toBe('Up to date')
    expect(metadataLabel(status({ syncingDown: true, syncDownProgress: 0.4 }))).toBe('Syncing 40%')
    expect(metadataLabel(status({ connected: false }))).toBe('Paused')
  })

  it('counts the first sync as syncing before it has fetched anything', () => {
    for (const syncGate of ['pending', 'active'] as const) {
      const s = status({ syncGate, syncingDown: false })
      expect(activity(s)).toBe('Syncing encrypted metadata')
      expect(metadataLabel(s)).toBe('Syncing')
    }
    expect(activity(status({ syncGate: 'idle' }))).toBe('Up to date')
  })

  it('says whether the indexer is reached', () => {
    expect(connectionLabel(status())).toBe('Connected')
    expect(connectionLabel(status({ connected: false }))).toBe('Connecting')
    expect(connectionLabel(status({ connected: false, connectionError: 'no' }))).toBe(
      'Not connected',
    )
    expect(connectionLabel(status({ connected: false, connectionProblem: 'unreachable' }))).toBe(
      "Can't reach",
    )
    expect(connectionLabel(status({ daemonReachable: false }))).toBe('Not running')
  })

  it('quotes a speed in bits, not bytes', () => {
    expect(formatBitrate(125_000)).toBe('1.0 Mbps')
  })

  it('calls the mount out as absent from this build when it cannot mount', () => {
    expect(mountLabel(status({ domain: 'unsupported' }))).toBe('Not in this build')
  })
})

describe('setup after signing in', () => {
  /** Just signed in: connected, the gate raised, nothing synced. */
  const fresh = (over: Partial<Status> = {}) =>
    status({ fileCount: 0, folderCount: 0, syncGate: 'pending', ...over })

  const states = (s: Status) =>
    Object.fromEntries(setupSteps(s, 'Sia Storage Dev').map((step) => [step.id, step.state]))

  it('lists the first sync as running until the daemon dismisses its gate', () => {
    expect(states(fresh())).toEqual({
      account: 'done',
      finder: 'done',
      metadata: 'active',
      folders: 'waiting',
    })
    expect(setupFinished(setupSteps(fresh(), 'Sia Storage Dev'))).toBe(false)
  })

  it('shows setup connecting, not stopped, before the daemon has first been read', () => {
    const steps = setupSteps(
      fresh({ shellKnown: false, daemonReachable: false }),
      'Sia Storage Dev',
    )
    expect(steps[0].state).toBe('active')
    expect(setupFailed(steps)).toBe(false)
  })

  it('does not call the first sync finished before the sync state has been read', () => {
    expect(states(fresh({ syncGate: 'unknown' })).metadata).toBe('active')
  })

  it('shows how far the first sync has got', () => {
    const [, , metadata] = setupSteps(
      fresh({ syncGate: 'active', syncingDown: true, syncDownProgress: 0.42 }),
      'Sia Storage Dev',
    )

    expect(metadata.label).toBe('Syncing encrypted metadata')
    expect(metadata.hint).toBe('42%')
    expect(metadata.progress).toBe(0.42)
  })

  it('finishes an account with nothing in it as soon as the gate is dismissed', () => {
    const s = fresh({ syncGate: 'dismissed' })
    const steps = setupSteps(s, 'Sia Storage Dev')

    expect(steps.map((step) => step.label)).toEqual([
      'Connected to sia.storage',
      'Added Sia Storage Dev to Finder',
      'Synced encrypted metadata',
      'Folders ready in Finder',
    ])
    expect(steps[2].hint).toBe('No files yet')
    expect(setupFinished(steps)).toBe(true)
  })

  it('says how many files the first sync brought', () => {
    const [, , metadata] = setupSteps(
      fresh({ syncGate: 'dismissed', fileCount: 1204 }),
      'Sia Storage Dev',
    )

    expect(metadata.hint).toBe((1204).toLocaleString() + ' files')
  })

  it('treats a daemon with no gate as synced once it stops syncing', () => {
    expect(states(fresh({ syncGate: 'idle', syncingDown: true })).metadata).toBe('active')
    expect(states(fresh({ syncGate: 'idle' })).metadata).toBe('done')
  })

  // The extension starts its pass some time after the sync and says
  // nothing until then, so folders with none written out are not yet done.
  it('waits for macOS to start on the folders the sync brought', () => {
    const s = fresh({
      syncGate: 'dismissed',
      folderCount: 20,
      materializing: { active: false, done: 0, total: 20, passes: 0 },
    })

    expect(states(s).folders).toBe('active')
  })

  it('counts folders as macOS writes them out, then finishes', () => {
    const during = fresh({
      syncGate: 'dismissed',
      materializing: { active: true, done: 3, total: 20, passes: 0 },
    })
    const after = fresh({
      syncGate: 'dismissed',
      materializing: { active: false, done: 20, total: 20, passes: 1 },
    })

    const folders = setupSteps(during, 'Sia Storage Dev')[3]
    expect(folders.state).toBe('active')
    expect(folders.hint).toBe('3 of 20')
    expect(folders.progress).toBe(0.15)
    expect(setupFinished(setupSteps(after, 'Sia Storage Dev'))).toBe(true)
  })

  // The extension can report a pass started and settled before the system
  // has listed a folder, so the count read is no evidence either way.
  it('finishes on a pass that settled before any folder was read', () => {
    const s = fresh({
      syncGate: 'dismissed',
      materializing: { active: false, done: 0, total: 20, passes: 1 },
    })

    expect(states(s).folders).toBe('done')
  })

  // A folder macOS has not written out is written when it is opened, so a
  // pass that never starts is not something to wait on for good.
  it('stops waiting on a folder pass that has had its time and never began', () => {
    const s = fresh({
      syncGate: 'dismissed',
      materializing: { active: false, done: 0, total: 20, passes: 0 },
    })
    const steps = setupSteps(s, 'Sia Storage Dev', { foldersOverdue: true })

    expect(awaitingFolderPass(s, setupSteps(s, 'Sia Storage Dev'))).toBe(true)
    expect(steps[3].state).toBe('skipped')
    expect(steps[3].label).toBe('Folders load as you open them')
    expect(setupFinished(steps)).toBe(true)
  })

  it('keeps counting a pass that is running, however long it has been', () => {
    const s = fresh({
      syncGate: 'dismissed',
      materializing: { active: true, done: 3, total: 20, passes: 0 },
    })
    const steps = setupSteps(s, 'Sia Storage Dev', { foldersOverdue: true })

    expect(awaitingFolderPass(s, steps)).toBe(false)
    expect(steps[3].state).toBe('active')
  })

  it('still says the folders are ready when a pass finishes after the wait ran out', () => {
    const s = fresh({
      syncGate: 'dismissed',
      materializing: { active: false, done: 20, total: 20, passes: 1 },
    })

    expect(setupSteps(s, 'Sia Storage Dev', { foldersOverdue: true })[3].label).toBe(
      'Folders ready in Finder',
    )
  })

  it('holds the folders step until the Finder folder is mounted', () => {
    const s = fresh({ syncGate: 'dismissed', domain: 'starting' })

    expect(states(s)).toEqual({
      account: 'done',
      finder: 'active',
      metadata: 'done',
      folders: 'waiting',
    })
  })

  it('skips the Finder steps in a build that cannot mount, and still finishes', () => {
    const steps = setupSteps(fresh({ syncGate: 'dismissed', domain: 'unsupported' }), 'Sia Storage')

    expect(steps.map((step) => [step.id, step.state])).toEqual([
      ['account', 'done'],
      ['finder', 'skipped'],
      ['metadata', 'done'],
    ])
    expect(setupFinished(steps)).toBe(true)
  })

  it('puts the reason under a step that failed', () => {
    const steps = setupSteps(
      fresh({
        connected: false,
        connectionError: "sia.storage refused this device's sign-in",
        connectionProblem: 'key-refused',
      }),
      'Sia Storage Dev',
    )

    expect(steps[0].state).toBe('failed')
    expect(steps[0].detail).toBe("sia.storage refused this Mac's sign-in")
    expect(steps[2].state).toBe('waiting')
    expect(setupFailed(steps)).toBe(true)
  })

  it('waits on the account step, without failing, while the indexer cannot be reached', () => {
    const steps = setupSteps(
      fresh({
        connected: false,
        connectionError: 'Could not reach sia.storage',
        connectionProblem: 'unreachable',
      }),
      'Sia Storage Dev',
    )

    expect(steps[0]).toMatchObject({
      label: 'Waiting to reach sia.storage',
      state: 'active',
      detail: null,
    })
    expect(setupFailed(steps)).toBe(false)
  })

  it('fails the Finder step when macOS refuses the folder', () => {
    const steps = setupSteps(fresh({ domain: 'error' }), 'Sia Storage Dev')

    expect(steps[1].state).toBe('failed')
    expect(steps[1].detail).toBe('The folder could not be registered with macOS')
  })

  it('names the indexer generically when its URL will not parse', () => {
    const [account] = setupSteps(fresh({ indexerUrl: '' }), 'Sia Storage Dev')

    expect(account.label).toBe('Connected to the indexer')
  })
})

describe('the indexer the tray names', () => {
  it('shows the host and drops the path', () => {
    expect(indexerLabel(status({ indexerUrl: 'https://sia.storage/v1/api' }))).toBe('sia.storage')
  })

  it('drops a username and password rather than rendering them', () => {
    expect(indexerLabel(status({ indexerUrl: 'https://user:pw@sia.storage' }))).toBe('sia.storage')
  })

  it('names a URL that will not parse instead of echoing it', () => {
    expect(indexerLabel(status({ indexerUrl: 'nowhere' }))).toBe('Custom indexer')
  })

  // `new URL` accepts this, reading `user:` as the scheme, and leaves the host
  // empty. Echoing the input on an empty host would put the password on screen.
  it('names a URL that parses to no host instead of echoing it', () => {
    expect(indexerLabel(status({ indexerUrl: 'user:pw@nowhere' }))).toBe('Custom indexer')
  })
})

const cache = (over: Partial<LocalCache>): LocalCache => ({
  bytes: 0,
  notUploadedBytes: 0,
  ...over,
})

describe('localCacheLabel', () => {
  it('shows what the cache holds', () => {
    expect(localCacheLabel(cache({ bytes: 1_200_000_000 }))).toBe(formatBytes(1_200_000_000))
  })

  it('shows a dash until the size has loaded', () => {
    expect(localCacheLabel(cache({ bytes: null }))).toBe('-')
  })
})

describe('localCacheBreakdown', () => {
  it('splits the cache into what has no backup and what was used recently', () => {
    expect(localCacheBreakdown(cache({ bytes: 36_000_000, notUploadedBytes: 19_000_000 }))).toEqual(
      [
        { id: 'cache-not-backed-up', label: 'Not backed up', value: formatBytes(19_000_000) },
        { id: 'cache-recently-used', label: 'Recently used', value: formatBytes(17_000_000) },
      ],
    )
  })

  it('shows the split for a small cache too', () => {
    expect(localCacheBreakdown(cache({ bytes: 1_000, notUploadedBytes: 400 }))).toEqual([
      { id: 'cache-not-backed-up', label: 'Not backed up', value: formatBytes(400) },
      { id: 'cache-recently-used', label: 'Recently used', value: formatBytes(600) },
    ])
  })

  it('leaves out a part that is empty', () => {
    expect(localCacheBreakdown(cache({ bytes: 36_000_000 })).map((l) => l.id)).toEqual([
      'cache-recently-used',
    ])
    expect(
      localCacheBreakdown(cache({ bytes: 36_000_000, notUploadedBytes: 36_000_000 })).map(
        (l) => l.id,
      ),
    ).toEqual(['cache-not-backed-up'])
    expect(localCacheBreakdown(cache({ bytes: 0 }))).toEqual([])
  })

  it('shows nothing while either size loads', () => {
    expect(localCacheBreakdown(cache({ bytes: null, notUploadedBytes: 5 }))).toEqual([])
    expect(localCacheBreakdown(cache({ bytes: 5, notUploadedBytes: null }))).toEqual([])
  })
})
