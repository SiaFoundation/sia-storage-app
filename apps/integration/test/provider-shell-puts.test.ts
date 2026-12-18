/*
 * Bytes a storage-provider shell puts at a path when it starts, for a file
 * saved or made while it was not running (`app.provider.create` with a time
 * and the version the bytes were edited from). A put joins the file at that
 * path and never names one, a put sent again after a stop adds nothing, and
 * the put stays current where the shell's own batch moved the file later
 * than the save, also against another device's save that arrives on either
 * side of the batch. On a device with a mount, the bytes the shell hands
 * over are recorded as the mount's copy of the file, and the record follows
 * the file where the batch gives it another id.
 */
import { createHash } from 'node:crypto'
import * as nodeFs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEmptyIndexerStorage, type MockIndexerStorage } from '@siastorage/sdk-mock'
import { createTestApp, type TestApp } from './app'
import { waitForCondition } from './utils'

const hash = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`

describe('Bytes a shell puts at a path with their time', () => {
  let storage: MockIndexerStorage
  let handoff: string
  let laptop: TestApp
  let staged = 0
  const stage = (text: string) => {
    const file = path.join(handoff, `staged-${++staged}`)
    nodeFs.writeFileSync(file, text)
    return file
  }
  const put = (device: TestApp, name: string, text: string, at: number, base?: string) =>
    device.app.provider.create(null, name, 'file', stage(text), { at, base: base ?? null })
  const versions = async (device: TestApp, name: string) =>
    (await device.app.files.getVersionHistory(name, null)).map((v) => v.hash)

  beforeEach(async () => {
    storage = createEmptyIndexerStorage()
    handoff = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'provider-shell-puts-'))
    laptop = createTestApp(storage, { handoffDir: handoff })
    await laptop.start()
  })

  afterEach(async () => {
    await laptop.shutdown()
    nodeFs.rmSync(handoff, { recursive: true, force: true })
  })

  it('join the file there, move nothing out of the trash, and add nothing sent again', async () => {
    const a = await laptop.app.provider.create(null, 'a.txt', 'file', stage('A'))
    const b = await laptop.app.provider.create(null, 'b.txt', 'file', stage('B'))
    await laptop.app.files.trashFile(b.id)
    const at = Date.now() + 10

    const sent = async () => {
      await put(laptop, 'a.txt', 'saved', at)
      await put(laptop, 'b.txt', 'kept', at)
      await put(laptop, 'c.txt', 'made', at)
    }
    await sent()
    const once = await laptop.getFiles()
    await sent()

    expect((await laptop.getFiles()).length).toBe(once.length)
    expect(await versions(laptop, 'a.txt')).toEqual([hash('saved'), hash('A')])
    expect(await versions(laptop, 'c.txt')).toEqual([hash('made')])
    expect(await laptop.getFileById(b.id)).toMatchObject({ trashedAt: expect.any(Number) })
    expect((await laptop.getFileById(a.id))?.trashedAt).toBeNull()
  })

  it('stay current over the version they were edited from where it is stamped later than the save, and add nothing as its unedited bytes', async () => {
    await laptop.app.provider.create(null, 'a.txt', 'file', stage('A'))
    const [base] = await laptop.app.files.getVersionHistory('a.txt', null)

    await put(laptop, 'a.txt', 'saved', base.updatedAt - 90, hash('A'))
    const again = await put(laptop, 'a.txt', 'A', base.updatedAt - 80, hash('A'))

    expect(await versions(laptop, 'a.txt')).toEqual([hash('saved'), hash('A')])
    expect(again).toMatchObject({ contentVersion: hash('saved'), stale: true })
  })

  describe('on a device with a mount', () => {
    beforeEach(async () => {
      await laptop.app.settings.setMount({ id: 'mount' })
    })

    it('records the bytes of a put sent again as the mount copy where the mount had no record of them', async () => {
      const at = Date.now() - 1000
      const first = await put(laptop, 'a.txt', 'A', at)
      const held = await laptop.app.mountCopies.read(first.id)
      await laptop.app.mountCopies.delete([first.id])

      const again = await put(laptop, 'a.txt', 'A', at)

      expect(again.id).toBe(first.id)
      expect(await laptop.app.mountCopies.read(first.id)).toMatchObject({
        fileId: held?.fileId,
        whole: true,
      })
    })

    describe('with another device', () => {
      let phone: TestApp

      beforeEach(async () => {
        phone = createTestApp(storage, { handoffDir: handoff })
        await phone.start()
      })

      afterEach(async () => {
        await phone.shutdown()
      })

      it("moves the mount copy of a file saved here to the id the batch gives it, where another device's later save keeps the old one", async () => {
        const a = await laptop.app.provider.create(null, 'a.txt', 'file', stage('A'))
        await laptop.app.provider.write(a.id, stage('saved'), hash('A'))
        const held = await laptop.app.mountCopies.read(a.id)
        await laptop.waitForNoActiveUploads()
        await waitForCondition(async () => (await versions(phone, 'a.txt'))[0] === hash('saved'), {
          timeout: 15_000,
          message: 'The phone has the save',
        })
        const at = Date.now()
        await new Promise((resolve) => setTimeout(resolve, 20))
        await phone.app.provider.write(a.id, stage('peer'), hash('saved'))
        await phone.waitForNoActiveUploads()
        await waitForCondition(async () => (await versions(laptop, 'a.txt'))[0] === hash('peer'), {
          timeout: 15_000,
          message: "The laptop has the phone's save",
        })

        await laptop.app.provider.applyBatch({
          files: [{ id: a.id, to: 'b.txt', at }],
          folders: [],
        })

        const moved = (await laptop.app.provider.list(null)).items.find((i) => i.name === 'b.txt')
        expect(moved?.id).not.toBe(a.id)
        expect(await laptop.app.mountCopies.read(moved!.id)).toMatchObject({
          fileId: held?.fileId,
        })
        expect(await laptop.app.mountCopies.read(a.id)).toBeNull()
      }, 60_000)
    })
  })

  describe('a file saved on this device while its shell was closed, saved on another device, and moved here later than both', () => {
    let phone: TestApp

    beforeEach(async () => {
      phone = createTestApp(storage, { handoffDir: handoff })
      await phone.start()
    })

    afterEach(async () => {
      await phone.shutdown()
    })

    // Times from the other device's save: this PC's save before it, after
    // it, or a millisecond after this PC's move.
    it.each([
      { saved: -10, moved: 80, peerFirst: true },
      { saved: -10, moved: 80, peerFirst: false },
      { saved: 10, moved: 90, peerFirst: true },
      { saved: 10, moved: 90, peerFirst: false },
      { saved: 81, moved: 80, peerFirst: true },
      { saved: 81, moved: 80, peerFirst: false },
    ])(
      "keeps this device's save current and the other device's next, saved at $saved and moved at $moved from it, the other device's first: $peerFirst",
      async ({ saved, moved, peerFirst }) => {
        const a = await laptop.app.provider.create(null, 'a.txt', 'file', stage('A'))
        await laptop.waitForNoActiveUploads()
        await waitForCondition(async () => (await versions(phone, 'a.txt')).length === 1, {
          timeout: 15_000,
          message: 'The phone has a.txt',
        })
        if (!peerFirst) laptop.pause()
        await phone.app.provider.write(a.id, stage('peer'), hash('A'))
        await phone.waitForNoActiveUploads()
        const [peer] = await phone.app.files.getVersionHistory('a.txt', null)
        if (peerFirst) {
          await waitForCondition(
            async () => (await versions(laptop, 'a.txt'))[0] === hash('peer'),
            {
              timeout: 15_000,
              message: "The laptop has the phone's save",
            },
          )
        }

        await laptop.app.provider.applyBatch({
          files: [{ id: a.id, to: 'b.txt', at: peer.updatedAt + moved }],
          folders: [],
        })
        await put(laptop, 'b.txt', 'saved', peer.updatedAt + saved, hash('A'))
        laptop.resume()

        const order = [hash('saved'), hash('peer'), hash('A')]
        await waitForCondition(async () => (await versions(laptop, 'b.txt')).length === 3, {
          timeout: 15_000,
          message: "The laptop has the phone's save at b.txt",
        })
        expect(await versions(laptop, 'b.txt')).toEqual(order)
        await laptop.waitForNoActiveUploads()
        await waitForCondition(
          async () => JSON.stringify(await versions(phone, 'b.txt')) === JSON.stringify(order),
          { timeout: 15_000, message: 'The phone has the same versions at b.txt' },
        )
      },
      60_000,
    )
  })
})
