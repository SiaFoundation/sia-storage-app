import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { systemImage } from '../src/android/emulators'

const ABI = 'arm64-v8a'
let dir: string | undefined

/** A system-images folder holding each `level/tag` given, for this ABI. */
function images(...installed: string[]): string {
  dir = mkdtempSync(join(tmpdir(), 'sim-system-images-'))
  for (const path of installed) mkdirSync(join(dir, path, ABI), { recursive: true })
  return dir
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('systemImage', () => {
  test('a minor API level is found when it is the only image', () => {
    expect(systemImage(images('android-36.1/google_apis_playstore'), ABI)).toBe(
      `system-images;android-36.1;google_apis_playstore;${ABI}`,
    )
  })

  test('a minor API level is picked over the whole levels below it', () => {
    const dir = images('android-35/google_apis', 'android-36/google_apis', 'android-36.1/default')
    expect(systemImage(dir, ABI)).toBe(`system-images;android-36.1;default;${ABI}`)
  })

  test('previews and extension levels are never picked', () => {
    const dir = images(
      'android-36/google_apis',
      'android-37.2-beta1/google_apis',
      'android-36-ext19/google_apis',
    )
    expect(systemImage(dir, ABI)).toBe(`system-images;android-36;google_apis;${ABI}`)
  })

  test('a level with no image for this ABI under a known tag is skipped', () => {
    const dir = images('android-36.1/google_apis_ps16k', 'android-36/google_apis')
    expect(systemImage(dir, ABI)).toBe(`system-images;android-36;google_apis;${ABI}`)
  })

  test('no image at all says which ABI to install one for', () => {
    expect(() => systemImage(images(), ABI)).toThrow(`No Android system image for ${ABI}`)
  })
})
