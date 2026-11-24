import { existsSync } from 'node:fs'
import { uint8ToHex } from '@siastorage/core'
import type { DatabaseAdapter, SdkAdapter, SdkAuthAdapters } from '@siastorage/core/adapters'
// oxlint-disable-next-line no-restricted-imports -- CLI daemon needs internal API to set SDK
import type { AppService, AppServiceInternal, ConnectionProblem } from '@siastorage/core/app'
import { createAppService } from '@siastorage/core/app'
import { APP_META, FS_EVICTABLE_MIN_AGE, USED_AT_UPDATE_INTERVAL } from '@siastorage/core/config'
import { runMigrations } from '@siastorage/core/db'
import { coreMigrations, sortMigrations } from '@siastorage/core/db/migrations'
import { getErrorMessage } from '@siastorage/core/lib/errors'
import { recordForcedReset } from '@siastorage/core/lib/forcedReset'
import type { FsIOAdapter } from '@siastorage/core/services/fsFileUri'
import type { UploadManager } from '@siastorage/core/services/uploader'
import {
  createJsonFileStorage,
  createNodeCryptoAdapter,
  createNodeDetectMimeType,
  createNodeDownloadAdapter,
  createNodeFsIO,
  createNodeSdkAdapter,
  createNodeSdkAuthAdapter,
  createBunThumbnailAdapter,
  createNodeUploaderAdapters,
  ensureDataDir,
  getDataDir,
  getPaths,
  type NodeSdkAuthResult,
} from '@siastorage/node-adapters'
import { createBunDatabase } from '@siastorage/node-adapters/bunDatabase'
import { cliVariant } from './lib/variant'
import { createFinderAgent } from './daemon/finderAgent'
import { createMountLink, mountAdapter, type MountLink } from './daemon/mountLink'

export const isTestMode = process.env.SIA_TEST_MODE === '1'

export type CliApp = {
  service: AppService
  internal: AppServiceInternal
  uploadManager: UploadManager
  db: DatabaseAdapter
  fsIO: FsIOAdapter
  paths: ReturnType<typeof getPaths>
  bootstrap: Bootstrap
  /** Carries the daemon's questions about the mount to an integration that stays connected. */
  mountLink: MountLink
}

export type CreateDatabaseFn = (path: string) => DatabaseAdapter

/**
 * Bundle of auth + SDK adapters chosen at startup. Holds the strategy for
 * connecting the SDK so callers don't need to know whether they're running
 * against a real indexer or a MockSdk.
 */
export type Bootstrap = {
  authAdapters: SdkAuthAdapters
  sdkAuth: NodeSdkAuthResult
  /** Set only when running with `SIA_TEST_MODE=1` — pre-attached during bootstrap. */
  testSdkAdapter?: SdkAdapter
  /**
   * Performs the SDK connection (real handshake or test-mode short-circuit).
   * Once `signal` is aborted, a connect still waiting on the indexer returns
   * false without attaching the SDK or starting the uploader.
   */
  connect: (app: CliApp, signal?: AbortSignal) => Promise<boolean>
}

async function buildBootstrap(): Promise<Bootstrap> {
  if (isTestMode) {
    const { createTestBootstrap } = await import('./testMode')
    return createTestBootstrap()
  }
  return createRealBootstrap()
}

function createRealBootstrap(): Bootstrap {
  const sdkAuth = createNodeSdkAuthAdapter()
  return {
    authAdapters: sdkAuth.adapters,
    sdkAuth,
    async connect(app, signal) {
      const indexerURL = await app.service.settings.getIndexerURL()
      // Host only: this text reaches the desktop tray verbatim, and a custom
      // indexer URL can carry credentials.
      const host = hostOf(indexerURL)
      // Each failure records what kind it is, so a client can tell a
      // connection still being attempted from one that needs the user.
      const fail = (problem: ConnectionProblem, why: string) => {
        app.service.connection.setState({
          isConnected: false,
          connectionError: why,
          connectionProblem: problem,
        })
        return false
      }

      const keyBytes = await app.service.auth.getAppKey(indexerURL)
      if (!keyBytes) return fail('no-account', 'No account on this device')

      const keyHex = uint8ToHex(new Uint8Array(keyBytes))
      let connected: boolean
      try {
        await sdkAuth.adapters.createBuilder(indexerURL, JSON.stringify(APP_META))
        connected = await sdkAuth.adapters.connectWithKey(keyHex)
      } catch (e) {
        // indexd answers a correctly signed request for a deleted account, or
        // a key issued before its database was replaced, with "unknown
        // account", and the SDK throws it as text. Asking again gets the same
        // answer, so it is a refusal rather than a failure to retry.
        if (getErrorMessage(e).toLowerCase().includes('unknown account')) {
          return fail('key-refused', `${host} refused this device's sign-in`)
        }
        // Otherwise the SDK throws when the indexer does not answer, and
        // returns false once it has answered and refused the key. The caller
        // retries what throws, so it is rethrown after recording.
        if (!signal?.aborted) fail('unreachable', `Could not reach ${host}`)
        throw e
      }
      // Shutdown aborts the signal after the uploader has drained and before
      // the database closes, and starting the uploader here would race both.
      if (signal?.aborted) return false
      if (!connected) return fail('key-refused', `${host} refused this device's sign-in`)

      const sdk = sdkAuth.getLastSdk()
      if (!sdk) return fail('no-client', 'The indexer connection produced no client')

      app.internal.setSdk(createNodeSdkAdapter(sdk))
      app.service.connection.setState({
        isConnected: true,
        connectionError: null,
        connectionProblem: null,
      })
      app.internal.initUploader()
      return true
    },
  }
}

/** Names an unparseable URL rather than echoing it, since the echo is what
 *  would put a password or a path in front of the user. */
function hostOf(url: string): string {
  try {
    return new URL(url).host || 'the indexer'
  } catch {
    return 'the indexer'
  }
}

export async function createCliAppService(
  dataDir?: string,
  opts?: { createDatabase?: CreateDatabaseFn; handoffDir?: string },
): Promise<CliApp> {
  const dir = dataDir ?? getDataDir(cliVariant())
  const p = getPaths(dir)
  ensureDataDir(dir)

  // A library a command creates, rather than the daemon, starts on the current
  // reset nonce. The daemon's first start would otherwise find a library that
  // never recorded one and reset it.
  const fresh = !existsSync(p.dbPath)
  const createDb = opts?.createDatabase ?? createBunDatabase
  const db = createDb(p.dbPath)
  await runMigrations(db, sortMigrations(coreMigrations))

  const storage = createJsonFileStorage(p.storagePath)
  if (fresh) await recordForcedReset(storage, cliVariant())
  const secrets = createJsonFileStorage(p.secretsPath, { mode: 0o600 })
  const crypto = createNodeCryptoAdapter()
  const fsIO = createNodeFsIO(p.filesDir)
  const uploaderAdapters = createNodeUploaderAdapters()
  const detectMimeType = createNodeDetectMimeType()
  const thumbnail = createBunThumbnailAdapter()

  const bootstrap = await buildBootstrap()

  const mountLink = createMountLink()
  const { service, internal, uploadManager } = createAppService({
    db,
    storage,
    secrets,
    crypto,
    fsIO,
    downloadObject: createNodeDownloadAdapter({
      fsIO,
      getAppKey: async (indexerURL: string) => service.auth.getAppKey(indexerURL),
    }),
    uploader: uploaderAdapters,
    sdkAuth: bootstrap.authAdapters,
    thumbnail,
    detectMimeType,
    handoffDir: opts?.handoffDir,
    usedAtUpdateIntervalMs: USED_AT_UPDATE_INTERVAL,
    cacheMinAgeMs: FS_EVICTABLE_MIN_AGE,
    // An integration that stays connected is asked directly. Otherwise only
    // a Mac can reach its file manager, through the Finder agent, and the
    // setting naming a mount decides whether either is ever used.
    mount: mountAdapter(mountLink, process.platform === 'darwin' ? createFinderAgent() : undefined),
  })

  // In test mode the test SDK, MockSdk or the mock network's client, attaches
  // before connectSdk runs, so the daemon comes up with an SDK already wired
  // and connecting only marks it connected and starts the uploader.
  if (bootstrap.testSdkAdapter) {
    internal.setSdk(bootstrap.testSdkAdapter)
  }

  return { service, internal, uploadManager, db, fsIO, paths: p, bootstrap, mountLink }
}

/** Performs the SDK connection chosen at bootstrap (real or test-mode). */
export function connectSdk(app: CliApp, signal?: AbortSignal): Promise<boolean> {
  return app.bootstrap.connect(app, signal)
}
