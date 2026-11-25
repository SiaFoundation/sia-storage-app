import type { DatabaseAdapter } from '@siastorage/core/adapters'
import * as sql from '@siastorage/core/db/sql'
import { naturalSortKey } from '@siastorage/core/lib/naturalSortKey'
import { objectColumns } from './objectRow'
import type { DatasetInfo, Row } from './types'

/*
 * A library shaped like the one a desktop tester reported in issue #1148,
 * where the status window's "not uploaded" counts ran long enough that the
 * daemon stopped answering its health check while they ran.
 *
 * At the time, all of the tester's 135,749 files were active and uploaded,
 * and 831 had a copy on the Mac. This library rounds those to 150,000 and
 * 1,000. Every file here has an object, sized as a real one is, except the
 * newest few hundred files and a few dozen older versions, which have a
 * local copy and are still waiting to upload. The counts and the uploader's
 * poll only ever match rows with a local copy, so a plan that starts from
 * `files` reads every row of the library to find a few hundred.
 */

export const STATUS_INDEXER_URL = 'https://bench.indexer'

type StatusProfile = {
  activeFiles: number
  /** Superseded versions of active files, current = 0. */
  olderVersions: number
  /** Active files with a local copy. */
  localCopies: number
  /** Of those, how many have no object yet. */
  waitingToUpload: number
  /** Older versions with a local copy and no object. */
  olderVersionsWaiting: number
}

const STATUS_PROFILE: StatusProfile = {
  activeFiles: 150_000,
  olderVersions: 500,
  localCopies: 1_000,
  waitingToUpload: 300,
  olderVersionsWaiting: 50,
}

const BATCH_SIZE = 5_000

export async function generateStatusDataset(
  db: DatabaseAdapter,
  profile: StatusProfile = STATUS_PROFILE,
): Promise<DatasetInfo> {
  const start = performance.now()
  const baseTime = Date.now() - 365 * 24 * 60 * 60 * 1000
  let files: Row[] = []
  let objects: Row[] = []
  let fsRows: Row[] = []
  let objectCount = 0
  let fsCount = 0
  let index = 0

  async function flush() {
    const [f, o, l] = [files, objects, fsRows]
    files = []
    objects = []
    fsRows = []
    await db.withTransactionAsync(async (tx) => {
      if (f.length > 0) await sql.insertMany(tx, 'files', f)
      if (o.length > 0) await sql.insertMany(tx, 'objects', o)
      if (l.length > 0) await sql.insertMany(tx, 'fs', l)
    })
  }

  async function add(opts: { name: string; current: 0 | 1; local: boolean; uploaded: boolean }) {
    const id = `s-${index}`
    const createdAt = baseTime + index * 1000
    const size = 10_000 + (index % 1000) * 1000
    files.push({
      id,
      name: opts.name,
      nameSortKey: naturalSortKey(opts.name),
      size,
      createdAt,
      updatedAt: createdAt + opts.current,
      type: 'image/jpeg',
      kind: 'file',
      mediaAssetId: null,
      hash: `hash-${index}`,
      addedAt: createdAt,
      thumbForId: null,
      thumbSize: null,
      directoryId: null,
      trashedAt: null,
      deletedAt: null,
      lostReason: null,
      current: opts.current,
      stackId: id,
    })
    if (opts.uploaded) {
      objects.push({
        fileId: id,
        indexerURL: STATUS_INDEXER_URL,
        id: `sobj-${index}`,
        ...objectColumns({ id, name: opts.name, size, hash: `hash-${index}`, createdAt }, index),
        createdAt,
        updatedAt: createdAt,
      })
      objectCount++
    }
    if (opts.local) {
      fsRows.push({ fileId: id, size, addedAt: createdAt, usedAt: createdAt })
      fsCount++
    }
    index++
    if (files.length >= BATCH_SIZE) await flush()
  }

  console.log(
    `Generating status dataset: ${profile.activeFiles.toLocaleString()} files, ${profile.localCopies} local copies`,
  )
  for (let i = 0; i < profile.olderVersions; i++) {
    const waiting = i < profile.olderVersionsWaiting
    await add({
      name: `active-${i}.jpg`,
      current: 0,
      local: waiting,
      uploaded: !waiting,
    })
  }
  for (let i = 0; i < profile.activeFiles; i++) {
    // The local copies are the newest files, the ones still being added.
    const local = i >= profile.activeFiles - profile.localCopies
    const waiting = i >= profile.activeFiles - profile.waitingToUpload
    await add({ name: `active-${i}.jpg`, current: 1, local, uploaded: !waiting })
  }
  await flush()

  const generationTimeMs = Math.round(performance.now() - start)
  console.log(`  Status dataset generated in ${(generationTimeMs / 1000).toFixed(1)}s`)
  return {
    totalRecords: index,
    currentFiles: profile.activeFiles,
    directories: 0,
    tags: 0,
    objectsPopulated: objectCount,
    fsPopulated: fsCount,
    generationTimeMs,
  }
}
