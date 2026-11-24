/*
 * The desktop daemon serves Finder before it has signed in, and its uploader
 * starts only once a sign-in succeeds, so Finder can save files while there is
 * no uploader to queue them with. Those saves wait and upload when it starts.
 * Auto-scan uploads are off here, so the poll cannot upload them instead, and
 * only the waiting queue can.
 */
import { createHash } from 'node:crypto'
import * as nodeFs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { type ContentHash, toContentHash } from '@siastorage/core/lib/contentHash'
import { createEmptyIndexerStorage, type MockIndexerStorage } from '@siastorage/sdk-mock'
import { createTestApp, type TestApp } from './app'
import { waitForCondition } from './utils'

const sha = (bytes: Uint8Array): ContentHash =>
  toContentHash(createHash('sha256').update(bytes).digest('hex'))

describe('Finder saves made before the uploader starts', () => {
  let shared: MockIndexerStorage
  let mac: TestApp
  let other: TestApp
  let handoff: string
  let staged = 0

  beforeEach(async () => {
    shared = createEmptyIndexerStorage()
    handoff = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'finder-saves-before-uploader-'))
    mac = createTestApp(shared, { handoffDir: handoff })
    other = createTestApp(shared, { handoffDir: handoff })
    await mac.start({ uploader: false })
    await mac.app.settings.setAutoScanUploads(false)
    await other.start()
  })

  afterEach(async () => {
    await mac.shutdown()
    await other.shutdown()
    nodeFs.rmSync(handoff, { recursive: true, force: true })
  })

  function stage(bytes: Uint8Array): string {
    const file = path.join(handoff, `staged-${++staged}`)
    nodeFs.writeFileSync(file, bytes)
    return file
  }

  async function read(device: TestApp, id: string): Promise<Buffer> {
    const dest = path.join(handoff, `fetched-${++staged}`)
    await device.app.provider.fetch(id, dest)
    return nodeFs.readFileSync(dest)
  }

  it('uploads each save once when the uploader starts, and not one trashed while it waited', async () => {
    const keptBytes = Buffer.from('saved before sign-in')
    const kept = await mac.app.provider.create(null, 'kept.txt', 'file', stage(keptBytes))
    const trashed = await mac.app.provider.create(
      null,
      'trashed.txt',
      'file',
      stage(Buffer.from('trashed before sign-in')),
    )
    await mac.app.files.trashFile(trashed.id)
    expect(shared.objects.size).toBe(0)

    mac.internal.initUploader()

    await waitForCondition(
      async () => {
        const item = await other.app.provider.item(kept.id)
        return item?.contentVersion === sha(keptBytes) && item.uploaded
      },
      { timeout: 30_000, message: 'the other device to see kept.txt uploaded' },
    )
    expect(await read(other, kept.id)).toEqual(keptBytes)
    await waitForCondition(() => mac.app.uploads.getEntry(kept.id) === undefined)
    expect(await mac.readLocalObjectsForFile(trashed.id)).toEqual([])
    expect(shared.objects.size).toBe(1)
  }, 60_000)
})
