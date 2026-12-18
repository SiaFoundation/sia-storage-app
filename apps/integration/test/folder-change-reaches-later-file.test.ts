/**
 * A folder deleted or renamed on one device, and a file another device put
 * in that folder before the change but synced only after it. Folders do not
 * sync, so the change reaches the second device's file only because the
 * first device records the change and applies it to the file when it
 * arrives, stamped above the file's own stamp.
 */

import { toContentHash } from '@siastorage/core/lib/contentHash'
import { createEmptyIndexerStorage } from '@siastorage/sdk-mock'
import * as crypto from 'crypto'
import * as nodeFs from 'fs'
import * as path from 'path'
import { createTestApp, type TestApp, waitForCondition } from './app'

async function addFileIn(
  app: TestApp,
  id: string,
  folder: string,
  name = `${id}.txt`,
): Promise<void> {
  await app.addFiles([
    (tempDir) => {
      const content = crypto.randomBytes(1024)
      const filePath = path.join(tempDir, `${id}.txt`)
      nodeFs.writeFileSync(filePath, content)
      return {
        id,
        name,
        type: 'text/plain',
        size: content.length,
        hash: toContentHash(crypto.createHash('sha256').update(content).digest('hex')),
        uri: `file://${filePath}`,
      }
    },
  ])
  const dir = await app.app.directories.getOrCreateAtPath(folder)
  await app.moveFileToDirectory(id, dir.id)
}

/** Waits until every change the device made is on the indexer. */
async function pushed(app: TestApp): Promise<void> {
  await app.waitForNoActiveUploads()
  const indexerURL = await app.app.settings.getIndexerURL()
  await app.waitForCondition(
    async () => (await app.app.localObjects.countSyncUp(indexerURL)) === 0,
    30_000,
  )
}

/** Stamps are milliseconds, and two changes in the same one would tie. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

describe("A folder changed on one device, and another device's file in it that syncs later", () => {
  let storage: ReturnType<typeof createEmptyIndexerStorage>
  let laptop: TestApp
  let phone: TestApp
  let tablet: TestApp | undefined

  beforeEach(async () => {
    storage = createEmptyIndexerStorage()
    laptop = createTestApp(storage)
    phone = createTestApp(storage)
    await laptop.start()
    await phone.start()
    // Both devices have Docs, with a file in it.
    await addFileIn(laptop, 'shared', 'Docs')
    await pushed(laptop)
    await waitForCondition(
      async () => (await phone.readDirectoryPathForFile('shared')) === 'Docs',
      {
        timeout: 15_000,
        message: 'The phone has the shared file in Docs',
      },
    )
  })

  afterEach(async () => {
    await laptop.shutdown()
    await phone.shutdown()
    await tablet?.shutdown()
    tablet = undefined
  })

  /** A third device that saves `late` in `folder` now and is offline until `setConnected(true)`. */
  async function tabletSavesLateOffline(folder = 'Docs'): Promise<TestApp> {
    tablet = createTestApp(storage)
    await tablet.start()
    await waitForCondition(
      async () => (await tablet!.readDirectoryPathForFile('shared')) === 'Docs',
      { timeout: 15_000, message: 'The tablet has the shared file in Docs' },
    )
    tablet.setConnected(false)
    await addFileIn(tablet, 'late', folder)
    await tick()
    return tablet
  }

  it('trashes on both devices a file the phone made in Docs before the laptop deleted Docs', async () => {
    laptop.pause()
    await addFileIn(phone, 'early', 'Docs')
    await pushed(phone)
    await tick()
    const docs = await laptop.app.directories.getByPath('Docs')
    await laptop.app.directories.deleteAndTrashFiles(docs!.id)
    laptop.resume()

    await waitForCondition(async () => (await laptop.getFileById('early'))?.trashedAt != null, {
      timeout: 15_000,
      message: "The laptop trashes the phone's earlier file when it arrives",
    })
    await waitForCondition(async () => (await phone.getFileById('early'))?.trashedAt != null, {
      timeout: 15_000,
      message: 'The phone takes the trash from the laptop',
    })
    expect(await laptop.app.directories.getByPath('Docs')).toBeNull()
  }, 60_000)

  it('moves on both devices a file the phone made in Docs before the laptop renamed Docs', async () => {
    laptop.pause()
    await addFileIn(phone, 'early', 'Docs')
    await pushed(phone)
    await tick()
    const docs = await laptop.app.directories.getByPath('Docs')
    await laptop.renameDirectory(docs!.id, 'Papers')
    laptop.resume()

    await waitForCondition(
      async () => (await laptop.readDirectoryPathForFile('early')) === 'Papers',
      { timeout: 15_000, message: "The laptop moves the phone's earlier file to Papers" },
    )
    await waitForCondition(
      async () =>
        (await phone.readDirectoryPathForFile('early')) === 'Papers' &&
        (await phone.readDirectoryPathForFile('shared')) === 'Papers',
      { timeout: 15_000, message: 'The phone has both files in Papers' },
    )
    expect(await laptop.app.directories.getByPath('Docs')).toBeNull()
  }, 60_000)

  it.each([
    ['before', 'laptop-a'],
    ['after', 'phone-a'],
  ])(
    "keeps the later save current on both devices where the phone saved a.txt in Docs %s the laptop's a.txt and synced after the laptop renamed Docs",
    async (when, current) => {
      phone.setConnected(false)
      if (when === 'before') await addFileIn(phone, 'phone-a', 'Docs', 'a.txt')
      await tick()
      await addFileIn(laptop, 'laptop-a', 'Docs', 'a.txt')
      await tick()
      if (when === 'after') await addFileIn(phone, 'phone-a', 'Docs', 'a.txt')
      await tick()
      const docs = await laptop.app.directories.getByPath('Docs')
      await laptop.renameDirectory(docs!.id, 'Papers')
      await pushed(laptop)
      phone.setConnected(true)

      const versions = async (app: TestApp) => {
        const papers = await app.app.directories.getByPath('Papers')
        if (!papers) return []
        return (await app.app.files.getVersionHistory('a.txt', papers.id)).map((v) => v.id)
      }
      const older = current === 'laptop-a' ? 'phone-a' : 'laptop-a'
      await waitForCondition(async () => (await versions(laptop)).length === 2, {
        timeout: 15_000,
        message: "The laptop moves the phone's a.txt to Papers",
      })
      await pushed(laptop)
      await waitForCondition(async () => (await versions(phone)).length === 2, {
        timeout: 15_000,
        message: 'The phone has both versions in Papers',
      })
      await pushed(phone)
      expect(await versions(laptop)).toEqual([current, older])
      expect(await versions(phone)).toEqual([current, older])
    },
    60_000,
  )

  it("keeps both of the phone's versions of a.txt in Docs on both devices where it saved one before the laptop renamed Docs and one after, and synced both after", async () => {
    phone.setConnected(false)
    await addFileIn(phone, 'phone-old', 'Docs', 'a.txt')
    await tick()
    const docs = await laptop.app.directories.getByPath('Docs')
    await laptop.renameDirectory(docs!.id, 'Papers')
    await pushed(laptop)
    await tick()
    await addFileIn(phone, 'phone-new', 'Docs', 'a.txt')
    // Both versions are on the indexer before the laptop syncs down again.
    laptop.pause()
    phone.setConnected(true)
    await pushed(phone)
    laptop.resume()

    const versions = async (app: TestApp, folder: string) => {
      const dir = await app.app.directories.getByPath(folder)
      if (!dir) return []
      return (await app.app.files.getVersionHistory('a.txt', dir.id)).map((v) => v.id)
    }
    await waitForCondition(async () => (await versions(laptop, 'Docs')).length === 2, {
      timeout: 15_000,
      message: "The laptop has both of the phone's versions in Docs",
    })
    await pushed(laptop)
    await pushed(phone)
    for (const device of [laptop, phone]) {
      expect(await versions(device, 'Docs')).toEqual(['phone-new', 'phone-old'])
      expect(await versions(device, 'Papers')).toEqual([])
    }
  }, 60_000)

  it('keeps on every device a file a tablet put in Docs/Sub before the laptop deleted Docs/Sub and then Docs, once the laptop restored Docs/Sub', async () => {
    await addFileIn(laptop, 'inner', 'Docs/Sub')
    await pushed(laptop)
    const late = await tabletSavesLateOffline('Docs/Sub')
    const sub = await laptop.app.directories.getByPath('Docs/Sub')
    await laptop.app.directories.deleteAndTrashFiles(sub!.id)
    await tick()
    const docs = await laptop.app.directories.getByPath('Docs')
    await laptop.app.directories.deleteAndTrashFiles(docs!.id)
    await tick()
    await laptop.app.files.restore(['inner'])
    await pushed(laptop)

    late.setConnected(true)
    await waitForCondition(
      async () =>
        (await laptop.getFileById('late')) !== null && (await phone.getFileById('late')) !== null,
      { timeout: 15_000, message: 'The laptop and the phone receive the late file' },
    )
    await pushed(late)
    await pushed(laptop)
    await pushed(phone)
    for (const device of [laptop, phone, late]) {
      expect(await device.getFileById('late')).toMatchObject({ trashedAt: null })
      expect(await device.readDirectoryPathForFile('late')).toBe('Docs/Sub')
    }
    expect(await laptop.readDirectoryPathForFile('inner')).toBe('Docs/Sub')
  }, 60_000)

  it('keeps on every device a file a tablet put in Docs before the laptop deleted Docs, once the phone restored Docs', async () => {
    const late = await tabletSavesLateOffline()
    const docs = await laptop.app.directories.getByPath('Docs')
    await laptop.app.directories.deleteAndTrashFiles(docs!.id)
    await waitForCondition(async () => (await phone.getFileById('shared'))?.trashedAt != null, {
      timeout: 15_000,
      message: 'The phone takes the trash from the laptop',
    })
    await tick()
    await phone.app.files.restore(['shared'])
    await waitForCondition(
      async () => (await laptop.readDirectoryPathForFile('shared')) === 'Docs',
      { timeout: 15_000, message: "The laptop takes the phone's restore" },
    )

    late.setConnected(true)
    await waitForCondition(
      async () =>
        (await laptop.getFileById('late')) !== null && (await phone.getFileById('late')) !== null,
      { timeout: 15_000, message: 'The laptop and the phone receive the late file' },
    )
    await pushed(late)
    await pushed(laptop)
    await pushed(phone)
    expect(await laptop.getFileById('late')).toMatchObject({ trashedAt: null })
    expect(await laptop.readDirectoryPathForFile('late')).toBe('Docs')
    expect(await phone.getFileById('late')).toMatchObject({ trashedAt: null })
    expect(await late.getFileById('late')).toMatchObject({ trashedAt: null })
  }, 60_000)

  it('keeps on every device a file a tablet put in Docs before the laptop and then the phone deleted Docs, once the laptop restored Docs', async () => {
    const late = await tabletSavesLateOffline()
    phone.pause()
    const docs = await laptop.app.directories.getByPath('Docs')
    await laptop.app.directories.deleteAndTrashFiles(docs!.id)
    await pushed(laptop)
    await tick()
    const phoneDocs = await phone.app.directories.getByPath('Docs')
    await phone.app.directories.deleteAndTrashFiles(phoneDocs!.id)
    const phoneDeletedAt = (await phone.getFileById('shared'))!.trashedAt!
    phone.resume()
    await waitForCondition(
      async () => (await laptop.getFileById('shared'))?.trashedAt === phoneDeletedAt,
      { timeout: 15_000, message: "The laptop takes the phone's later delete of Docs" },
    )
    await tick()
    await laptop.app.files.restore(['shared'])
    await pushed(laptop)
    await waitForCondition(
      async () => (await phone.readDirectoryPathForFile('shared')) === 'Docs',
      {
        timeout: 15_000,
        message: "The phone takes the laptop's restore",
      },
    )

    late.setConnected(true)
    await waitForCondition(
      async () =>
        (await laptop.getFileById('late')) !== null && (await phone.getFileById('late')) !== null,
      { timeout: 15_000, message: 'The laptop and the phone receive the late file' },
    )
    await pushed(late)
    await pushed(laptop)
    await pushed(phone)
    for (const device of [laptop, phone, late]) {
      expect(await device.getFileById('late')).toMatchObject({ trashedAt: null })
      expect(await device.readDirectoryPathForFile('late')).toBe('Docs')
    }
  }, 60_000)

  it('trashes on every device a file a tablet put in Docs before the laptop deleted Docs, where the phone then moved a Docs file elsewhere without the delete', async () => {
    const late = await tabletSavesLateOffline()
    phone.pause()
    const docs = await laptop.app.directories.getByPath('Docs')
    await laptop.app.directories.deleteAndTrashFiles(docs!.id)
    const deletedAt = (await laptop.getFileById('shared'))!.trashedAt!
    await pushed(laptop)
    await tick()
    const other = await phone.createDirectory('Other')
    await phone.moveFileToDirectory('shared', other.id)
    phone.resume()
    await waitForCondition(
      async () => (await laptop.readDirectoryPathForFile('shared')) === 'Other',
      { timeout: 15_000, message: "The laptop takes the phone's later move out of the trash" },
    )

    late.setConnected(true)
    await waitForCondition(
      async () =>
        (await laptop.getFileById('late'))?.trashedAt != null &&
        (await phone.getFileById('late'))?.trashedAt != null &&
        (await late.getFileById('late'))?.trashedAt != null,
      { timeout: 15_000, message: 'The late file is in the trash on every device' },
    )
    expect(await laptop.getFileById('late')).toMatchObject({ trashedAt: deletedAt })
    expect(await laptop.getFileById('shared')).toMatchObject({ trashedAt: null })
  }, 60_000)

  it('keeps on both devices a file the phone made in Docs before the laptop deleted Docs, once a batch puts Docs back', async () => {
    laptop.pause()
    await addFileIn(phone, 'early', 'Docs')
    await pushed(phone)
    await tick()
    const docs = await laptop.app.directories.getByPath('Docs')
    await laptop.app.directories.deleteAndTrashFiles(docs!.id)
    // A storage-provider shell finds Docs put back from the Recycle Bin.
    await laptop.app.provider.applyBatch({
      files: [{ id: 'shared', to: 'Docs/shared.txt', at: Date.now() + 10 }],
      folders: [],
    })
    laptop.resume()

    await waitForCondition(async () => (await laptop.getFileById('early')) !== null, {
      timeout: 15_000,
      message: "The laptop receives the phone's earlier file",
    })
    await pushed(laptop)
    await pushed(phone)
    expect(await laptop.getFileById('early')).toMatchObject({ trashedAt: null })
    expect(await laptop.readDirectoryPathForFile('early')).toBe('Docs')
    expect(await laptop.getFileById('shared')).toMatchObject({ trashedAt: null })
    expect(await phone.getFileById('early')).toMatchObject({ trashedAt: null })
  }, 60_000)
})
