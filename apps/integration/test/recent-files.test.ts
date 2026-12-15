/**
 * The recent files list, the desktop app's Activity tab, and the library
 * sorted by date added, on a device that signs in after another device has
 * added files. The device that syncs them later has to list them at the
 * times the first device added them, in the same order, rather than all at
 * the moment they reached it.
 */

import { createEmptyIndexerStorage, type MockIndexerStorage } from '@siastorage/sdk-mock'
import { createTestApp, generateTestFiles, type TestApp, waitForCondition } from './app'
import type { TestFileFactory } from './utils'
import { sleep } from './utils'

describe("recent files on a device that syncs another device's files later", () => {
  let shared: MockIndexerStorage
  let laptop: TestApp
  let desktop: TestApp | undefined

  beforeEach(async () => {
    shared = createEmptyIndexerStorage()
    laptop = createTestApp(shared)
    await laptop.start()
  })

  afterEach(async () => {
    await laptop.shutdown()
    await desktop?.shutdown()
    desktop = undefined
  })

  async function recent(app: TestApp) {
    return app.app.files.recent(await app.app.settings.getIndexerURL(), 10)
  }

  async function addAndUpload(app: TestApp, factories: TestFileFactory[]) {
    const added = await app.addFiles(factories)
    await waitForCondition(
      async () => {
        const rows = await recent(app)
        return added.every((f) => rows.find((r) => r.id === f.id)?.uploaded)
      },
      { timeout: 15_000, message: 'uploads finish' },
    )
    return added
  }

  /** Starts the second device once the first is done, and waits until it lists `count` files. */
  async function signInLater(count: number): Promise<{ app: TestApp; signedInAt: number }> {
    // A gap so a time taken at sign-in cannot pass for one taken at upload.
    await sleep(300)
    const signedInAt = Date.now()
    const app = createTestApp(shared)
    desktop = app
    await app.start()
    await waitForCondition(async () => (await recent(app)).length === count, {
      timeout: 15_000,
      message: `desktop syncs ${count} files`,
    })
    return { app, signedInAt }
  }

  it("lists the files as added, not updated, at times from before this device signed in, in the other device's order, and sorts them by date added in that order", async () => {
    // Added out of id order, so a sort that falls back to id on equal times
    // still disagrees with the order they were added in.
    const added = []
    for (const i of [3, 1, 2]) {
      added.push(...(await addAndUpload(laptop, generateTestFiles(1, { startId: i }))))
    }
    // Renaming the oldest file moves it to the end of what sync sends, so it
    // reaches the second device last and arrival order differs from add order.
    await laptop.app.files.renameFile(added[0].id, 'renamed.bin')
    const indexerURL = await laptop.app.settings.getIndexerURL()
    await waitForCondition(
      async () => (await laptop.app.localObjects.countSyncUp(indexerURL)) === 0,
      { timeout: 15_000, message: 'rename syncs up' },
    )
    const onLaptop = await recent(laptop)

    const later = await signInLater(3)
    const onDesktop = await recent(later.app)

    expect(onDesktop.map((f) => f.id)).toEqual(onLaptop.map((f) => f.id))
    const byDateAdded = (app: TestApp) =>
      app.app.library.sortedFileIds({ sortBy: 'ADDED', tags: [] }, 10, 0)
    expect(await byDateAdded(later.app)).toEqual(await byDateAdded(laptop))
    for (const f of onDesktop) expect(f.addedAt).toBeLessThan(later.signedInAt)
    expect(onDesktop.map((f) => f.updated)).toEqual([false, false, false])
  })

  it('brings an edit made on the other device back to the top as updated', async () => {
    const [first] = await addAndUpload(laptop, generateTestFiles(1, { startId: 1 }))
    await addAndUpload(laptop, generateTestFiles(1, { startId: 2 }))
    const later = await signInLater(2)

    // The same name saved again with new bytes is a new version of the file.
    const [edit] = generateTestFiles(1, { startId: 3 })
    const sameName: TestFileFactory = (dir) => ({ ...edit(dir), name: first.name })
    const [saved] = await addAndUpload(laptop, [sameName])

    await waitForCondition(async () => (await recent(later.app))[0]?.id === saved.id, {
      timeout: 15_000,
      message: 'desktop lists the edit first',
    })
    const top = (await recent(later.app))[0]
    expect(top.updated).toBe(true)
    expect(top.name).toBe(first.name)
  })
})
