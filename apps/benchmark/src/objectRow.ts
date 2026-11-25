import { SLAB_SIZE, UPLOAD_DATA_SHARDS, UPLOAD_PARITY_SHARDS } from '@siastorage/core/config'
import type { Row } from './types'

/*
 * The stored columns of an object row, as large as a real upload's.
 *
 * Most of an object row is its slab list: one entry per SLAB_SIZE of the
 * file, each naming a root and a host key for every data and parity sector,
 * 30 in all. That comes to about 5 KB for a file of up to 40 MiB, so a table
 * page holds one row. A benchmark that stored an empty list fit dozens of rows
 * on a page, and a query that reads object rows read a fraction of the pages
 * it reads on a device, more so when those pages are not in memory.
 *
 * The keys and signatures have the byte lengths the mock network gives them,
 * and the metadata is stored in place of its ciphertext as the mock network
 * stores it.
 */

const SECTORS_PER_SLAB = UPLOAD_DATA_SHARDS + UPLOAD_PARITY_SHARDS

function hex(seed: number, bytes: number): string {
  const unit = seed.toString(16).padStart(8, '0')
  return unit.repeat(Math.ceil((bytes * 2) / unit.length)).slice(0, bytes * 2)
}

/** The slab list JSON the app stores for a file of `size` bytes. */
export function slabsJson(size: number, seed: number): string {
  const slabs = []
  for (let offset = 0, i = 0; offset < Math.max(size, 1); offset += SLAB_SIZE, i++) {
    const sectors = []
    for (let s = 0; s < SECTORS_PER_SLAB; s++) {
      sectors.push({ root: hex(seed + i * 64 + s, 32), hostKey: `ed25519:${hex(s, 32)}` })
    }
    slabs.push({
      version: 1,
      encryptionKey: hex(seed + i, 32),
      minShards: UPLOAD_DATA_SHARDS,
      sectors,
      offset: 0,
      length: Math.min(SLAB_SIZE, size - offset),
    })
  }
  return JSON.stringify(slabs)
}

/** Every column of an object row other than its ids and timestamps. */
export function objectColumns(
  file: { id: string; name: string; size: number; hash: string; createdAt: number },
  seed: number,
): Pick<
  Row,
  | 'slabs'
  | 'encryptedDataKey'
  | 'encryptedMetadataKey'
  | 'encryptedMetadata'
  | 'dataSignature'
  | 'metadataSignature'
> {
  const metadata = JSON.stringify({
    id: file.id,
    name: file.name,
    type: 'image/jpeg',
    kind: 'file',
    size: file.size,
    hash: file.hash,
    directory: '',
    trashedAt: null,
    createdAt: file.createdAt,
    updatedAt: file.createdAt,
  })
  return {
    slabs: slabsJson(file.size, seed),
    encryptedDataKey: hex(seed, 32),
    encryptedMetadataKey: hex(seed + 1, 32),
    encryptedMetadata: Buffer.from(metadata).toString('hex'),
    dataSignature: hex(seed + 2, 64),
    metadataSignature: hex(seed + 3, 64),
  }
}
