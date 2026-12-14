import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SquirrelWindowsOptions } from 'electron-winstaller'
import { windowsIdentity } from './env'
import {
  makeInstaller,
  peMachine,
  removeSignature,
  squirrelPackageName,
  squirrelVersion,
  windowsAppIcon,
  windowsAppUserModelId,
  windowsBuildArgs,
  windowsConfig,
  windowsExecutableName,
  windowsFileVersion,
  windowsReleaseFiles,
  windowsRelease,
  windowsRuntimeName,
} from './win32'

/** The first bytes of a PE image: the DOS header pointing at a COFF header for `machine`. */
function peHeader(machine: number): Uint8Array {
  const bytes = new Uint8Array(0x100)
  const view = new DataView(bytes.buffer)
  view.setUint16(0, 0x5a4d, true)
  view.setUint32(0x3c, 0x80, true)
  view.setUint32(0x80, 0x00004550, true)
  view.setUint16(0x84, machine, true)
  return bytes
}

/**
 * A 0x400-byte PE32+ image, its optional header at 0x98 with 16 data
 * directories, and `trailer` appended. With a `certificate` the certificate
 * table entry, at 0x128, names that range of the result.
 */
function pe32Plus(
  options: {
    magic?: number
    trailer?: number
    certificate?: { offset: number; size: number }
  } = {},
): Uint8Array {
  const bytes = new Uint8Array(0x400 + (options.trailer ?? 0))
  bytes.set(peHeader(0x8664).subarray(0, 0x88))
  const view = new DataView(bytes.buffer)
  view.setUint16(0x98, options.magic ?? 0x20b, true)
  view.setUint32(0x98 + 108, 16, true)
  for (let i = 0x200; i < bytes.length; i++) bytes[i] = i & 0xff
  if (options.certificate) {
    view.setUint32(0x128, options.certificate.offset, true)
    view.setUint32(0x12c, options.certificate.size, true)
  }
  return bytes
}

function withFile(bytes: Uint8Array, run: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'sia-pe-'))
  try {
    const path = join(dir, 'bun.exe')
    writeFileSync(path, bytes)
    run(path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('the Windows build identity', () => {
  it('reads the beta identity from the committed example file alone', () => {
    expect(windowsIdentity('beta', {})).toEqual({
      appBundleId: 'sia.storage.desktop.beta',
      extBundleId: 'sia.storage.desktop.beta.file-provider',
      domainId: 'sia-beta',
      domainDisplay: 'Sia Storage Beta',
      appName: 'Sia Storage Beta',
      updateChannel: 'beta',
    })
  })

  it('takes a SIA_* variable over the example file', () => {
    expect(windowsIdentity('prod', { SIA_APP_NAME: 'Sia Storage Nightly' }).appName).toBe(
      'Sia Storage Nightly',
    )
  })

  it('names a context that does not exist', () => {
    expect(() => windowsIdentity('staging', {})).toThrow(/No such build context: staging/)
  })

  it("keeps the example file's value under a blank SIA_* variable", () => {
    expect(windowsIdentity('beta', { SIA_APP_NAME: ' ', SIA_DOMAIN_ID: '' })).toMatchObject({
      appName: 'Sia Storage Beta',
      domainId: 'sia-beta',
    })
  })
})

describe('the Windows app folder', () => {
  it('names the executables after the app', () => {
    expect(windowsExecutableName('Sia Storage Beta')).toBe('SiaStorageBeta.exe')
    expect(windowsRuntimeName('Sia Storage Beta')).toBe('Sia Storage Beta Sync.exe')
  })

  it('gives the beta its own icon', () => {
    expect(windowsAppIcon('sia.storage.desktop.beta')).toBe('windows-beta.ico')
    expect(windowsAppIcon('sia.storage.desktop')).toBe('windows.ico')
    expect(windowsAppIcon('sia.storage.desktop.dev')).toBe('windows.ico')
  })

  it('keeps the numbers of a prerelease and puts the build last', () => {
    expect(windowsFileVersion('1.2.0-rc.3', '41')).toBe('1.2.0.41')
    expect(windowsFileVersion('0.1.0', '1')).toBe('0.1.0.1')
  })

  it('refuses a part Windows cannot hold', () => {
    expect(() => windowsFileVersion('1.2.0', '70000')).toThrow(/0 to 65535, not 70000/)
    expect(() => windowsFileVersion('1.2.0', '41abc')).toThrow(/0 to 65535, not 41abc/)
    expect(() => windowsFileVersion('70000.0.0', '1')).toThrow(/0 to 65535, not 70000/)
  })

  it('refuses a version that is not three numbers', () => {
    expect(() => windowsFileVersion('1.2', '1')).toThrow(/Not a version: 1.2/)
    expect(() => windowsFileVersion('1.2.0.4', '1')).toThrow(/Not a version/)
  })

  it('names the bundled runtime and provider in the config', () => {
    const config = windowsConfig(windowsIdentity('beta', {}), '1.2.0+41.abc.1234')

    expect(config).toEqual({
      domainId: 'sia-beta',
      displayName: 'Sia Storage Beta',
      extensionBundleId: 'sia.storage.desktop.beta.file-provider',
      daemonBuild: '1.2.0+41.abc.1234',
      daemonRuntime: 'Sia Storage Beta Sync.exe',
      provider: 'provider.js',
      appUserModelId: 'com.squirrel.SiaStorageBetaApp.SiaStorageBeta',
      updates: { channel: 'beta', asset: 'Sia-Storage-Beta-{version}-x64-RELEASES' },
    })
  })

  it('writes no update settings for a context with no update channel', () => {
    const config = windowsConfig(windowsIdentity('dev', {}), '1.2.0+41.abc.1234')
    expect(config).not.toHaveProperty('updates')
  })
})

describe('the Windows installer', () => {
  it('names the Squirrel package and the shortcut id after the app', () => {
    expect(squirrelPackageName('Sia Storage Beta')).toBe('SiaStorageBetaApp')
    expect(windowsAppUserModelId('Sia Storage')).toBe('com.squirrel.SiaStorageApp.SiaStorage')
  })

  it('gives no context a package id that begins another, which Squirrel would read as one package', () => {
    const ids = ['prod', 'beta', 'dev', 'test'].map((context) =>
      squirrelPackageName(windowsIdentity(context, {}).appName),
    )
    for (const id of ids) {
      expect(ids.filter((other) => other !== id && other.startsWith(id))).toEqual([])
    }
  })

  it('names the beta and shipping files of one release apart', () => {
    expect(windowsReleaseFiles('Sia Storage Beta', '1.2.0')).toEqual({
      setup: 'Sia-Storage-Beta-1.2.0-x64-setup.exe',
      releases: 'Sia-Storage-Beta-1.2.0-x64-RELEASES',
      nupkg: 'SiaStorageBetaApp-1.2.0-full.nupkg',
    })
    expect(windowsReleaseFiles('Sia Storage', '1.2.0').setup).toBe(
      'Sia-Storage-1.2.0-x64-setup.exe',
    )
  })

  it('names the package with the version Squirrel orders', () => {
    expect(windowsReleaseFiles('Sia Storage Beta', '1.2.0-rc.3').nupkg).toBe(
      'SiaStorageBetaApp-1.2.0-rc0003-full.nupkg',
    )
  })

  it('pads prerelease numbers so Squirrel puts rc.10 after rc.9, and leaves a stable version as it is', () => {
    expect(squirrelVersion('1.2.0-rc.9')).toBe('1.2.0-rc0009')
    expect(squirrelVersion('1.2.0-rc.10')).toBe('1.2.0-rc0010')
    expect(squirrelVersion('1.2.0-rc.10') > squirrelVersion('1.2.0-rc.9')).toBe(true)
    expect(squirrelVersion('1.2.0')).toBe('1.2.0')
    expect(squirrelVersion('1.2.0+41')).toBe('1.2.0')
    expect(() => squirrelVersion('1.2.0-rc.10000')).toThrow(/past 9999/)
  })
})

describe('packing the installer', () => {
  const identity = windowsIdentity('beta', {})
  const build = { appDir: 'C:\\build\\Sia Storage Beta', executable: '', version: '1.2.0' }

  /** Stands in for Squirrel, writing the files it writes, less any named in `skip`. */
  function fakePack(skip: string[] = []) {
    const calls: SquirrelWindowsOptions[] = []
    const pack = async (options: SquirrelWindowsOptions) => {
      calls.push(options)
      mkdirSync(options.outputDirectory!, { recursive: true })
      const written = [options.setupExe!, 'SiaStorageBetaApp-1.2.0-full.nupkg', 'RELEASES']
      for (const name of written.filter((name) => !skip.includes(name))) {
        writeFileSync(join(options.outputDirectory!, name), name)
      }
    }
    return { calls, pack }
  }

  async function withOutDir(run: (outDir: string) => Promise<void>) {
    const outDir = mkdtempSync(join(tmpdir(), 'sia-installer-'))
    try {
      await run(outDir)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  }

  it('names the release list after the app, and packs unsigned without a signing vendor folder', async () => {
    await withOutDir(async (outDir) => {
      const { calls, pack } = fakePack()
      const installer = await makeInstaller(identity, build, { pack, outDir })

      expect(calls[0]).toMatchObject({
        appDirectory: build.appDir,
        name: 'SiaStorageBetaApp',
        exe: 'SiaStorageBeta.exe',
        setupExe: 'Sia-Storage-Beta-1.2.0-x64-setup.exe',
        noDelta: true,
        noMsi: true,
      })
      expect(calls[0]!.signWithParams).toBeUndefined()
      expect(calls[0]!.vendorDirectory).toBeUndefined()
      expect(installer.releases).toBe(join(outDir, 'Sia-Storage-Beta-1.2.0-x64-RELEASES'))
      expect(existsSync(installer.releases)).toBe(true)
      expect(existsSync(join(outDir, 'RELEASES'))).toBe(false)
    })
  })

  it('has Squirrel sign what it makes through the signing vendor folder', async () => {
    await withOutDir(async (outDir) => {
      const { calls, pack } = fakePack()
      await makeInstaller(identity, build, { pack, outDir, signingVendor: 'C:\\vendor' })
      expect(calls[0]).toMatchObject({ vendorDirectory: 'C:\\vendor' })
      expect(calls[0]!.signWithParams).toBeTruthy()
    })
  })

  it('fails when Squirrel wrote no Setup.exe, rather than release without one', async () => {
    await withOutDir(async (outDir) => {
      const { pack } = fakePack(['Sia-Storage-Beta-1.2.0-x64-setup.exe'])
      await expect(makeInstaller(identity, build, { pack, outDir })).rejects.toThrow(
        /Squirrel wrote no .*setup\.exe/,
      )
    })
  })

  it('refuses a partial set of signing variables before it builds anything', async () => {
    await expect(
      windowsRelease({
        context: 'beta',
        version: '1.2.0',
        environment: { AZURE_KEY_VAULT_URI: 'https://vault.example' },
      }),
    ).rejects.toThrow(/missing AZURE_CLIENT_ID/)
  })
})

describe('the build command', () => {
  it('names no runtime and keeps the provider check when given only a context', () => {
    expect(windowsBuildArgs(['test'])).toEqual({
      context: 'test',
      runtime: undefined,
      checkProvider: true,
    })
  })

  it('reads the runtime to ship and turns the provider check off', () => {
    expect(
      windowsBuildArgs([
        'test',
        '--runtime',
        'C:\\Tools\\bun-1.3.14\\bun.exe',
        '--no-provider-check',
      ]),
    ).toEqual({ context: 'test', runtime: 'C:\\Tools\\bun-1.3.14\\bun.exe', checkProvider: false })
  })

  it('refuses a second context', () => {
    expect(() => windowsBuildArgs(['test', 'beta'])).toThrow('one context')
  })
})

describe('the PE machine', () => {
  it('tells x64 from arm64, x86 and any other machine', () => {
    expect(peMachine(peHeader(0x8664))).toBe('x64')
    expect(peMachine(peHeader(0xaa64))).toBe('arm64')
    expect(peMachine(peHeader(0x014c))).toBe('x86')
    expect(peMachine(peHeader(0x01c4))).toBe('other')
  })

  it('reads an MZ header with no PE signature, or one pointing past the bytes read, as none', () => {
    const dosOnly = peHeader(0x8664)
    new DataView(dosOnly.buffer).setUint32(0x80, 0, true)
    expect(peMachine(dosOnly)).toBeNull()

    const pastTheEnd = peHeader(0x8664)
    new DataView(pastTheEnd.buffer).setUint32(0x3c, 0x1000, true)
    expect(peMachine(pastTheEnd)).toBeNull()
  })

  it('reads anything that is not a PE image as none', () => {
    expect(peMachine(new Uint8Array(0x100))).toBeNull()
    expect(peMachine(new TextEncoder().encode('#!/bin/sh\n'))).toBeNull()
  })
})

describe('removing a signature before stamping', () => {
  it('zeroes the certificate table entry and cuts the file where the table starts', () => {
    const signed = pe32Plus({ trailer: 0x100, certificate: { offset: 0x400, size: 0x100 } })
    withFile(signed, (path) => {
      removeSignature(path)
      const after = readFileSync(path)
      expect(after.length).toBe(0x400)
      expect(after.readBigUInt64LE(0x128)).toBe(0n)
      const expected = Buffer.from(signed.subarray(0, 0x400))
      expected.fill(0, 0x128, 0x130)
      expect(after.equals(expected)).toBe(true)
    })
  })

  it('leaves an unsigned file byte for byte', () => {
    const unsigned = pe32Plus({ trailer: 0x100 })
    withFile(unsigned, (path) => {
      removeSignature(path)
      expect(readFileSync(path).equals(Buffer.from(unsigned))).toBe(true)
    })
  })

  it('refuses a certificate table that is not at the end of the file, and changes nothing', () => {
    const misplaced = pe32Plus({ trailer: 0x180, certificate: { offset: 0x400, size: 0x100 } })
    withFile(misplaced, (path) => {
      expect(() => removeSignature(path)).toThrow(/not the end of the file/)
      expect(readFileSync(path).equals(Buffer.from(misplaced))).toBe(true)
    })
  })

  it('refuses a 32-bit PE image rather than read its header as PE32+', () => {
    withFile(pe32Plus({ magic: 0x10b }), (path) => {
      expect(() => removeSignature(path)).toThrow(
        /not a PE32\+ image \(optional header magic 0x10b\)/,
      )
    })
  })
})
