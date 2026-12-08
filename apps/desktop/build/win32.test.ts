import { describe, expect, it } from 'bun:test'
import { windowsIdentity } from './env'
import {
  peMachine,
  windowsAppIcon,
  windowsConfig,
  windowsExecutableName,
  windowsFileVersion,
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

describe('the Windows build identity', () => {
  it('reads the beta identity from the committed example file alone', () => {
    expect(windowsIdentity('beta', {})).toEqual({
      appBundleId: 'sia.storage.desktop.beta',
      extBundleId: 'sia.storage.desktop.beta.file-provider',
      domainId: 'sia-beta',
      domainDisplay: 'Sia Storage Beta',
      appName: 'Sia Storage Beta',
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
    })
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
