import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { finderPath, revealTarget } from './finderPath'

const MOUNT = '/Users/me/Library/CloudStorage/SiaStorage-SiaStorage'

describe('the Finder path of a library file', () => {
  it('puts a file at the top of the library directly under the mount', () => {
    expect(finderPath(MOUNT, null, 'notes.txt')).toBe(`${MOUNT}/notes.txt`)
  })

  it('puts a filed file under each of its folders', () => {
    expect(finderPath(MOUNT, 'Photos/2026', 'beach.jpg')).toBe(`${MOUNT}/Photos/2026/beach.jpg`)
  })

  it('refuses a name or folder that steps outside the mount', () => {
    expect(finderPath(MOUNT, null, '..')).toBeNull()
    expect(finderPath(MOUNT, '../..', 'x')).toBeNull()
    expect(finderPath(MOUNT, 'Photos/../..', 'x')).toBeNull()
    expect(finderPath(MOUNT, null, '../escape')).toBeNull()
  })

  it('keeps a name or folder that only starts with two dots', () => {
    expect(finderPath(MOUNT, null, '..notes.txt')).toBe(`${MOUNT}/..notes.txt`)
    expect(finderPath(MOUNT, '..drafts', 'x')).toBe(`${MOUNT}/..drafts/x`)
  })

  it.each([
    { name: 'setup.exe/x', mount: MOUNT, path: undefined },
    { name: 'setup.exe/x', mount: 'C:\\Users\\me\\Sia Storage', path: win32 },
    { name: 'setup.exe\\x', mount: 'C:\\Users\\me\\Sia Storage', path: win32 },
  ])('refuses a name holding a separator, $name, under $mount', ({ name, mount, path }) => {
    expect(finderPath(mount, null, name, path)).toBeNull()
  })

  it('refuses an empty name or an empty folder segment', () => {
    expect(finderPath(MOUNT, null, '')).toBeNull()
    expect(finderPath(MOUNT, 'Photos//2026', 'x')).toBeNull()
  })
})

describe('where an activity row points the file manager', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-reveal-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const mount = join(dir, 'Sia Storage')
  mkdirSync(join(mount, 'docs'), { recursive: true })
  writeFileSync(join(mount, 'docs', 'a.txt'), '')
  // A library file at the path of a folder the file manager could not hold.
  writeFileSync(join(mount, 'Setup.exe'), '')

  it.each([
    {
      name: 'shows the file where it is',
      path: ['docs', 'a.txt'],
      show: true,
      at: ['docs', 'a.txt'],
    },
    {
      name: 'opens the folder of a file not written out yet',
      path: ['docs', 'b.txt'],
      show: false,
      at: ['docs'],
    },
    {
      name: "opens the mount where a file holds the folder's path, rather than open that file",
      path: ['Setup.exe', 'notes.txt'],
      show: false,
      at: [],
    },
    {
      name: 'opens the mount where the folder is missing too',
      path: ['gone', 'c.txt'],
      show: false,
      at: [],
    },
  ])('$name', async ({ path, show, at }) => {
    const target = join(mount, ...at)

    expect(await revealTarget(mount, join(mount, ...path))).toEqual(
      show ? { show: target } : { open: target },
    )
  })
})
