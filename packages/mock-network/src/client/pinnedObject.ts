/**
 * Object handles for the mock network. A mock object has no keys or slabs, so
 * a handle is its id, size, timestamps and plaintext metadata.
 *
 * Sealing stores the plaintext metadata where the real SDK puts ciphertext,
 * and a slab list shaped like a real upload's whose lengths add up to the
 * size. That is how openLocalPinnedObject gets a handle back from a stored
 * LocalObject with no request, which it has to because the SDK method is
 * synchronous.
 */
import type { AppKeyRef, PinnedObjectRef, SealedObjectRef } from '@siastorage/core/adapters'
import { SLAB_SIZE, UPLOAD_DATA_SHARDS, UPLOAD_PARITY_SHARDS } from '@siastorage/core/config'
import type { LocalObject } from '@siastorage/core/encoding/localObject'
import type { Slab } from '@siastorage/core/types'
import { fromHex, type WireObject } from '../protocol'

type ObjectState = {
  id: string
  metadata: ArrayBuffer
  size: bigint
  createdAt: Date
  updatedAt: Date
}

/**
 * The slabs a real upload of `size` bytes is stored in: one per SLAB_SIZE of
 * data, each naming a sector on every one of its 30 data and parity hosts.
 * That list is about 5 KB a slab and most of an object row in the app's
 * database, so a device here stores rows as large as a phone or a Mac does,
 * and a query that reads them reads as many pages. No sector exists, so the
 * roots and host keys are made up from the object id. They use no hash,
 * since the phone app bundles this file and React Native has no node:crypto.
 */
function sealedSlabs(id: string, size: bigint): Slab[] {
  const seed = Array.from(id, (c) => c.charCodeAt(0).toString(16))
    .join('')
    .padEnd(64, '0')
    .slice(0, 64)
  const total = Number(size)
  const slabs: Slab[] = []
  for (let offset = 0, i = 0; offset < Math.max(total, 1); offset += SLAB_SIZE, i++) {
    const sectors = []
    for (let s = 0; s < UPLOAD_DATA_SHARDS + UPLOAD_PARITY_SHARDS; s++) {
      const tag = `${i.toString(16).padStart(4, '0')}${s.toString(16).padStart(4, '0')}`
      sectors.push({
        root: `${seed.slice(0, 56)}${tag}`,
        hostKey: `ed25519:${seed.slice(8)}${tag}`,
      })
    }
    slabs.push({
      version: 1,
      encryptionKey: new ArrayBuffer(32),
      minShards: UPLOAD_DATA_SHARDS,
      sectors,
      offset: 0,
      length: Math.min(SLAB_SIZE, total - offset),
    })
  }
  return slabs
}

function handle(state: ObjectState): PinnedObjectRef {
  return {
    id: () => state.id,
    metadata: () => state.metadata,
    // Local only, as in the real SDK. The network sees it on the next
    // pinObject or updateObjectMetadata.
    updateMetadata: (metadata) => {
      state.metadata = metadata
    },
    size: () => state.size,
    encodedSize: () => state.size,
    slabs: () => [],
    createdAt: () => state.createdAt,
    updatedAt: () => state.updatedAt,
    seal: (_appKey: AppKeyRef): SealedObjectRef => ({
      id: state.id,
      slabs: sealedSlabs(state.id, state.size),
      encryptedDataKey: new ArrayBuffer(32),
      encryptedMetadataKey: new ArrayBuffer(32),
      encryptedMetadata: state.metadata.slice(0),
      dataSignature: new ArrayBuffer(64),
      metadataSignature: new ArrayBuffer(64),
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
    }),
  }
}

export function pinnedObjectFromWire(w: WireObject): PinnedObjectRef {
  return handle({
    id: w.id,
    metadata: fromHex(w.metadata).buffer,
    size: BigInt(w.size),
    createdAt: new Date(w.createdAt),
    updatedAt: new Date(w.updatedAt),
  })
}

export function openLocalPinnedObject(object: LocalObject): PinnedObjectRef {
  const size = object.slabs.reduce((sum, slab) => sum + BigInt(slab.length), 0n)
  return handle({
    id: object.id,
    metadata: object.encryptedMetadata.slice(0),
    size,
    createdAt: object.createdAt,
    updatedAt: object.updatedAt,
  })
}
