/*
 * Authenticode signing for the Windows build, with the Sia Foundation's
 * certificate in Azure Key Vault, through AzureSignTool, as the
 * SiaFoundation/desktop apps sign theirs.
 *
 * The five AZURE_* variables name the vault, the certificate and the
 * service principal allowed to sign with it. A build signs when the vault or
 * the certificate is named, and then needs all five, since a release that
 * was meant to be signed must not ship unsigned without anyone noticing.
 * With neither named it is unsigned, which runs once a person clicks past
 * SmartScreen. The other three are Azure's standard credential variables,
 * which the Azure CLI and SDKs read too, so a machine set up for those still
 * builds unsigned.
 *
 * What is signed: every executable, DLL and native addon in the app folder,
 * before Squirrel packs it, and then what Squirrel makes while it packs,
 * through the signtool.exe in `squirrelSigntool.ts`: the launcher stub the
 * Start menu shortcut and the login item start, Squirrel's Update.exe, and
 * Setup.exe.
 */

import { $ } from 'bun'
import { readdirSync } from 'node:fs'
import { extname, join } from 'node:path'

const VARIABLES = [
  'AZURE_KEY_VAULT_URI',
  'AZURE_CLIENT_ID',
  'AZURE_TENANT_ID',
  'AZURE_CLIENT_SECRET',
  'AZURE_CERT_NAME',
] as const

const TIMESTAMP_URL = 'http://timestamp.digicert.com'

/** The file types Windows checks a signature on, of those the app folder holds. */
const SIGNED_EXTENSIONS = new Set(['.exe', '.dll', '.node'])

export type Signer = (file: string) => Promise<void>

/** AzureSignTool's arguments for one file, in the short forms SiaFoundation/desktop passes. */
export function azureSignArgs(
  values: Record<(typeof VARIABLES)[number], string>,
  file: string,
): string[] {
  return [
    'sign',
    '-kvu',
    values.AZURE_KEY_VAULT_URI,
    '-kvi',
    values.AZURE_CLIENT_ID,
    '-kvt',
    values.AZURE_TENANT_ID,
    '-kvs',
    values.AZURE_CLIENT_SECRET,
    '-kvc',
    values.AZURE_CERT_NAME,
    '-fd',
    'sha256',
    '-tr',
    TIMESTAMP_URL,
    '-td',
    'sha256',
    file,
  ]
}

/** A signer for the certificate the environment names, or null for an unsigned build. */
export function azureSigner(environment: Record<string, string | undefined>): Signer | null {
  const named = (key: (typeof VARIABLES)[number]) => Boolean(environment[key]?.trim())
  if (!named('AZURE_KEY_VAULT_URI') && !named('AZURE_CERT_NAME')) return null
  const missing = VARIABLES.filter((key) => !named(key))
  if (missing.length > 0) {
    throw new Error(
      `Signing needs all five AZURE_* variables, and is missing ${missing.join(', ')}`,
    )
  }
  const values = Object.fromEntries(
    VARIABLES.map((key) => [key, environment[key]!.trim()]),
  ) as Record<(typeof VARIABLES)[number], string>
  return async (file) => {
    // The tool's output for a file is printed only when signing it fails.
    const out = await $`azuresigntool ${azureSignArgs(values, file)}`.quiet().nothrow()
    if (out.exitCode !== 0) {
      throw new Error(
        `AzureSignTool could not sign ${file}: ${`${out.stdout}\n${out.stderr}`.trim()}`,
      )
    }
  }
}

/** Every file under `dir` Windows checks a signature on. */
export function signableFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && SIGNED_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      out.push(join(entry.parentPath, entry.name))
    }
  }
  return out.sort()
}

export async function signFolder(dir: string, sign: Signer): Promise<void> {
  for (const file of signableFiles(dir)) {
    console.log(`Signing ${file.slice(dir.length + 1)}`)
    await sign(file)
  }
}
