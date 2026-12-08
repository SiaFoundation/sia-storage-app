import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { azureSignArgs, azureSigner, signableFiles } from './windowsSign'

const values = {
  AZURE_KEY_VAULT_URI: 'https://vault.example',
  AZURE_CLIENT_ID: 'client',
  AZURE_TENANT_ID: 'tenant',
  AZURE_CLIENT_SECRET: 'secret',
  AZURE_CERT_NAME: 'cert',
}

describe('signing the Windows build', () => {
  it('builds unsigned when no AZURE_* variable is set', () => {
    expect(azureSigner({ PATH: 'C:\\Windows' })).toBeNull()
  })

  it('builds unsigned with only the Azure credentials other tools read, naming no vault or certificate', () => {
    const { AZURE_CLIENT_ID, AZURE_TENANT_ID, AZURE_CLIENT_SECRET } = values
    expect(azureSigner({ AZURE_CLIENT_ID, AZURE_TENANT_ID, AZURE_CLIENT_SECRET })).toBeNull()
  })

  it('refuses a partial set rather than shipping unsigned', () => {
    expect(() => azureSigner({ AZURE_KEY_VAULT_URI: 'https://vault.example' })).toThrow(
      /missing AZURE_CLIENT_ID, AZURE_TENANT_ID, AZURE_CLIENT_SECRET, AZURE_CERT_NAME/,
    )
    expect(() => azureSigner({ ...values, AZURE_CERT_NAME: ' ' })).toThrow(
      /missing AZURE_CERT_NAME/,
    )
  })

  it('returns a signer when all five are set', () => {
    expect(azureSigner(values)).toBeFunction()
  })

  it('passes the vault, the service principal, the certificate and a timestamp, with the file last', () => {
    expect(azureSignArgs(values, 'C:\\app\\SiaStorage.exe')).toEqual([
      'sign',
      '-kvu',
      'https://vault.example',
      '-kvi',
      'client',
      '-kvt',
      'tenant',
      '-kvs',
      'secret',
      '-kvc',
      'cert',
      '-fd',
      'sha256',
      '-tr',
      'http://timestamp.digicert.com',
      '-td',
      'sha256',
      'C:\\app\\SiaStorage.exe',
    ])
  })

  it('finds every executable, DLL and addon in the folder to sign, at any depth', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sia-sign-'))
    try {
      mkdirSync(join(dir, 'resources', 'node_modules'), { recursive: true })
      for (const file of [
        'SiaStorage.exe',
        'ffmpeg.DLL',
        'resources.pak',
        join('resources', 'Sia Storage Sync.exe'),
        join('resources', 'daemon.js'),
        join('resources', 'node_modules', 'sia-storage.node'),
      ]) {
        writeFileSync(join(dir, file), '')
      }

      expect(signableFiles(dir).map((file) => file.slice(dir.length + 1))).toEqual(
        [
          'SiaStorage.exe',
          'ffmpeg.DLL',
          join('resources', 'Sia Storage Sync.exe'),
          join('resources', 'node_modules', 'sia-storage.node'),
        ].sort(),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
