/*
 * Reads the signing and identity settings for a build context. The rest of
 * this header describes the macOS build. A Windows build reads only the
 * identity, as `windowsIdentity` says.
 *
 * Three layers, later ones winning: the committed `<context>.example.env`
 * carries the identity (bundle ids, names) and blanks for the five values
 * that are one machine's or one team's secrets; a gitignored `<context>.env`
 * fills those in on a developer Mac; and `SIA_*` variables in the environment
 * fill them in on a CI runner, which has no env file to write.
 *
 * Every value but SIA_LINK_CLI and SIA_UPDATE_CHANNEL is required. A missing
 * one is reported by name rather than left to surface later as a codesign or
 * fileproviderd failure that names nothing.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const envDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'env')

export type BuildEnv = {
  teamId: string
  signIdentity: string
  appBundleId: string
  extBundleId: string
  fileProviderGroup: string
  appProfile: string
  extProfile: string
  domainId: string
  domainDisplay: string
  appName: string
  /** A file in apps/desktop/assets/icons. */
  appIcon: string
  /** Whether packaging points `~/.local/bin/sia` at this build. `SIA_LINK_CLI=false` turns it off. */
  linkCli: boolean
  /** Which releases the built app updates itself from. Null builds an app that never checks. */
  updateChannel: 'beta' | 'stable' | null
}

const FIELDS: Array<[Exclude<keyof BuildEnv, 'linkCli' | 'updateChannel'>, string]> = [
  ['teamId', 'SIA_TEAM_ID'],
  ['signIdentity', 'SIA_SIGN_IDENTITY'],
  ['appBundleId', 'SIA_APP_BUNDLE_ID'],
  ['extBundleId', 'SIA_EXT_BUNDLE_ID'],
  ['fileProviderGroup', 'SIA_FILEPROVIDER_GROUP'],
  ['appProfile', 'SIA_APP_PROFILE'],
  ['extProfile', 'SIA_EXT_PROFILE'],
  ['domainId', 'SIA_DOMAIN_ID'],
  ['domainDisplay', 'SIA_DOMAIN_DISPLAY'],
  ['appName', 'SIA_APP_NAME'],
  ['appIcon', 'SIA_APP_ICON'],
]

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1).replace(/^["']|["']$/g, '')
  }
  return out
}

function requireKeys(values: Record<string, string>, keys: readonly string[], source: string) {
  const missing = keys.filter((key) => !values[key]?.trim())
  if (missing.length > 0) throw new Error(`${source} is missing: ${missing.join(', ')}`)
}

function updateChannelOf(values: Record<string, string>): BuildEnv['updateChannel'] {
  const channel = values.SIA_UPDATE_CHANNEL?.trim() || null
  if (channel !== null && channel !== 'beta' && channel !== 'stable') {
    throw new Error(`SIA_UPDATE_CHANNEL is ${channel}, not beta or stable`)
  }
  return channel
}

export function resolveEnv(values: Record<string, string>, source: string): BuildEnv {
  requireKeys(
    values,
    FIELDS.map(([, key]) => key),
    source,
  )
  const out = {
    linkCli: values.SIA_LINK_CLI?.trim() !== 'false',
    updateChannel: updateChannelOf(values),
  } as BuildEnv
  for (const [field, key] of FIELDS) out[field] = values[key]!.trim()
  for (const [field, key] of [
    ['appProfile', 'SIA_APP_PROFILE'],
    ['extProfile', 'SIA_EXT_PROFILE'],
  ] as const) {
    if (!existsSync(out[field])) throw new Error(`${key} names no file: ${out[field]}`)
  }
  return out
}

/** The `SIA_*` settings present and non-blank in an environment. */
export function envOverrides(
  environment: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of [...FIELDS.map(([, key]) => key), 'SIA_LINK_CLI', 'SIA_UPDATE_CHANNEL']) {
    const value = environment[key]
    if (value?.trim()) out[key] = value
  }
  return out
}

/** The committed example file for a context, with the `SIA_*` environment over it. */
function contextValues(
  context: string,
  environment: Record<string, string | undefined>,
  local?: string,
): { example: string; values: Record<string, string> } {
  const example = join(envDir, `${context}.example.env`)
  if (!existsSync(example)) throw new Error(`No such build context: ${context}`)
  return {
    example,
    values: {
      ...parseEnv(readFileSync(example, 'utf8')),
      ...(local ? parseEnv(readFileSync(local, 'utf8')) : {}),
      ...envOverrides(environment),
    },
  }
}

/** The merged settings before validation, and where to say they came from. */
export function readEnvValues(
  context: string,
  environment: Record<string, string | undefined>,
): { values: Record<string, string>; source: string } {
  const file = join(envDir, `${context}.env`)
  const local = existsSync(file) ? file : undefined
  const { example, values } = contextValues(context, environment, local)
  // SIA_LINK_CLI and SIA_UPDATE_CHANNEL are build switches, not signing
  // settings, so on their own they do not stand in for the env file.
  const overrides = envOverrides(environment)
  if (!local && !FIELDS.some(([, key]) => key in overrides)) {
    throw new Error(
      `No ${context}.env in apps/desktop/env. Copy ${context}.example.env and fill in the five blanks.`,
    )
  }
  return { values, source: local ?? `${example} plus the SIA_* environment` }
}

export function loadEnv(
  context = process.env.SIA_CONTEXT ?? 'dev',
  environment: Record<string, string | undefined> = process.env,
): BuildEnv {
  const { values, source } = readEnvValues(context, environment)
  return resolveEnv(values, source)
}

const IDENTITY_FIELDS = [
  'appBundleId',
  'extBundleId',
  'domainId',
  'domainDisplay',
  'appName',
] as const

/** What a Windows build takes from a context: its identity and update channel, and none of the Apple signing settings. */
export type WindowsIdentity = Pick<BuildEnv, (typeof IDENTITY_FIELDS)[number] | 'updateChannel'>

/**
 * The identity a Windows build is named and registered under, from the
 * committed example file with `SIA_*` variables over it. A gitignored env
 * file exists to fill in the five Apple values, which a Windows build has no
 * use for, so it reads none.
 */
export function windowsIdentity(
  context: string,
  environment: Record<string, string | undefined> = process.env,
): WindowsIdentity {
  const { example, values } = contextValues(context, environment)
  const keys = FIELDS.filter(([field]) =>
    (IDENTITY_FIELDS as readonly string[]).includes(field),
  ) as Array<[(typeof IDENTITY_FIELDS)[number], string]>
  requireKeys(
    values,
    keys.map(([, key]) => key),
    example,
  )
  const out = { updateChannel: updateChannelOf(values) } as WindowsIdentity
  for (const [field, key] of keys) out[field] = values[key]!.trim()
  return out
}
