/**
 * Sign-in for simulation test mode. Connection requests, approval and
 * registration go to the mock network, which a test can make approve or deny, so a phone signs in the way
 * a CLI or desktop device does and its key is one the network knows.
 */
import type { SdkAdapter } from '@siastorage/core/adapters'
import { createRemoteSdk, type FileOpener, type FileSender } from '@siastorage/mock-network/client'
import { createRemoteAuth, type RemoteAuth } from '@siastorage/mock-network/client/auth'
import { MOCK_PHRASE } from '@siastorage/mock-network/protocol'
// oxlint-disable-next-line no-restricted-imports -- File constructor + .writableStream() (async)
import { File } from 'expo-file-system'
import { FileSystemUploadType, uploadAsync } from 'expo-file-system/legacy'
import RNFS from 'react-native-fs'
import { validateRecoveryPhrase } from 'react-native-sia'
import type { MobileSdkAuth } from '../adapters/auth'

/**
 * Streams the file from disk in native code. The real SDK reads upload files
 * itself, so bytes pulled through JavaScript here would be a cost the app
 * does not have.
 */
const sendFileNatively: FileSender = async (path, blobsUrl, headers) => {
  const uri = path.startsWith('file://') ? path : `file://${path}`
  const res = await uploadAsync(blobsUrl, uri, {
    httpMethod: 'POST',
    uploadType: FileSystemUploadType.BINARY_CONTENT,
    headers,
  })
  if (res.status >= 400) throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 300)}`)
  const body = JSON.parse(res.body) as { blobId: string; size: string }
  return { blobId: body.blobId, size: body.size }
}

const openFileForWrite: FileOpener = async (path) => {
  const uri = path.startsWith('file://') ? path : `file://${path}`
  await RNFS.writeFile(uri, '')
  const writer = new File(uri).writableStream().getWriter()
  return {
    write: (bytes) => writer.write(bytes),
    close: () => writer.close(),
  }
}

export class SimSdkAuth implements MobileSdkAuth {
  private readonly sdk: SdkAdapter
  private readonly auth: RemoteAuth
  private connected = false
  private onConnectedHandler: ((appKeyHex: string, indexerUrl: string) => Promise<void>) | null =
    null

  constructor(network: { url: string; device: string }) {
    this.sdk = createRemoteSdk({
      ...network,
      sendFile: sendFileNatively,
      openFile: openFileForWrite,
    })
    this.auth = createRemoteAuth(network)
  }

  setOnConnected(handler: (appKeyHex: string, indexerUrl: string) => Promise<void>): void {
    this.onConnectedHandler = handler
  }

  getLastSdkAdapter(): SdkAdapter | null {
    return this.connected ? this.sdk : null
  }

  createBuilder(): void {
    this.auth.createBuilder('', '')
  }

  requestConnection(): Promise<string> {
    return this.auth.requestConnection()
  }

  waitForApproval(): Promise<void> {
    return this.auth.waitForApproval()
  }

  // Not asked of the network: a phone relaunched while a scenario holds it
  // offline has always come up connected, and scenarios that kill an offline
  // phone rely on that, as they do for a CLI device.
  async connectWithKey(): Promise<boolean> {
    this.connected = true
    return true
  }

  async register(mnemonic: string): Promise<string> {
    const appKey = await this.auth.register(mnemonic)
    this.connected = true
    return appKey
  }

  // Every device on the mock network generates the one phrase, so a phone and
  // a CLI device that each start a new account hold the same key.
  generateRecoveryPhrase(): string {
    return MOCK_PHRASE
  }

  validateRecoveryPhrase(phrase: string): void {
    validateRecoveryPhrase(phrase)
  }

  async onConnected(appKeyHex: string, indexerUrl: string): Promise<void> {
    await this.onConnectedHandler?.(appKeyHex, indexerUrl)
  }

  cancelAuth(): void {
    this.auth.cancelAuth()
  }
}
