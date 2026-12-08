/*
 * Assembles Sia Storage.app around the stock Electron bundle.
 *
 * Three payloads: the electron-vite bundles, the daemon as a Bun runtime plus a
 * script, and the extension as an .appex under Contents/PlugIns, which must be
 * in place before the outer signature seals it. Laid out here rather than by
 * electron-builder, which embeds a provisioning profile only for Mac App Store
 * targets. Each non-obvious step carries the symptom it prevents.
 */

import { $ } from 'bun'
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnv, type BuildEnv } from './env'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = join(root, '..', '..')
// Apple Silicon only, as is the daemon's native addon below. An Intel build
// would need both, and there is no consumer asking for one.
export const ARCH = 'arm64'
const TARGET = `${ARCH}-apple-macos13.0`
/** Also the executable name inside the helper bundle, and what Electron spawns. */
const AGENT_NAME = 'SiaDomainAgent'
// What Finder and Get Info show. The desktop package is what a desktop
// release bumps, so the CLI's version would go stale on the bundle.
export const APP_VERSION = (
  await Bun.file(join(repoRoot, 'apps', 'desktop', 'package.json')).json()
).version as string
// The version the extension presents in its handshake, via its own plist key.
// Read from the CLI so the extension and the daemon it talks to can never
// disagree about which build they are.
const DAEMON_VERSION = (await Bun.file(join(repoRoot, 'apps', 'cli', 'package.json')).json())
  .version as string

/**
 * The name of a file a release attaches for this app: `Sia Storage Beta` at
 * `1.2.0-rc.0` becomes `Sia-Storage-Beta-1.2.0-rc.0-arm64.dmg`. The installed
 * app finds its update zip by this name, so the two must not drift.
 */
export function releaseFileName(
  appName: string,
  version: string,
  extension: 'dmg' | 'zip',
  arch = ARCH,
): string {
  return `${appName.replace(/\s+/g, '-')}-${version}-${arch}.${extension}`
}

/**
 * The file name the Bun runtime ships under, which is also the daemon's
 * process name. A bare executable outside a bundle shows in Activity Monitor
 * under its file name, so as `bun` the daemon is unrecognisable, and the
 * variant is in the name because several often run on one Mac.
 */
export function daemonRuntimeName(appName: string): string {
  return `${appName} Sync`
}

/**
 * The file name of the domain agent's second copy, installed bare in
 * `Contents/MacOS`, which the daemon runs to act on the Finder domain. The
 * system finds a File Provider through the calling process's main bundle,
 * and only from here is that the app, which holds the extension. From the
 * helper bundle every per-domain call fails. Bare, it shows in Activity
 * Monitor under this name, as the daemon does.
 */
export function finderAgentName(appName: string): string {
  return `${appName} Finder Agent`
}

export type BuildResult = {
  appPath: string
  appexPath: string
  agentPath: string
  /** The bare agent executable in `Contents/MacOS`. */
  finderAgentPath: string
  resourcesPath: string
  frameworksPath: string
  /** The bundled Bun runtime the daemon runs under. */
  runtimePath: string
}

export type BuildOptions = {
  /** CFBundleShortVersionString. A release passes the tag's version; package.json otherwise. */
  version?: string
  /** CFBundleVersion. A release passes the CI run number so two builds of one tag differ. */
  buildNumber?: string
}

export async function build(env: BuildEnv, options: BuildOptions = {}): Promise<BuildResult> {
  const stamp: Stamp = {
    version: options.version ?? APP_VERSION,
    build: options.buildNumber ?? '1',
  }
  const commit = (await $`git rev-parse --short HEAD`.cwd(repoRoot).nothrow().text()).trim()
  const daemonBuild = daemonBuildId(stamp, commit || 'nogit')
  const out = join(root, 'dist')
  const appPath = join(out, `${env.appName}.app`)
  rmSync(appPath, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })

  const electron = join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app')
  if (!existsSync(electron)) {
    throw new Error(`No Electron at ${electron}. Run bun run desktop:setup.`)
  }
  cpSync(electron, appPath, { recursive: true, verbatimSymlinks: true })

  const contents = join(appPath, 'Contents')
  const resources = join(contents, 'Resources')
  const frameworks = join(contents, 'Frameworks')
  const appexContents = join(contents, 'PlugIns', 'SiaFileProvider.appex', 'Contents')
  mkdirSync(join(appexContents, 'MacOS'), { recursive: true })

  const executable = env.appName.replace(/\s+/g, '')
  await $`mv ${join(contents, 'MacOS', 'Electron')} ${join(contents, 'MacOS', executable)}`

  const agentPath = join(contents, 'Helpers', `${AGENT_NAME}.app`)
  const agentContents = join(agentPath, 'Contents')
  mkdirSync(join(agentContents, 'MacOS'), { recursive: true })

  // The Info.plist written below replaces Electron's and its icon entry, so the
  // icon is copied in here and named there, or macOS shows the generic one.
  const icon = join(root, 'assets', 'icons', env.appIcon)
  if (!existsSync(icon))
    throw new Error(`SIA_APP_ICON names no file in assets/icons: ${env.appIcon}`)
  cpSync(icon, join(resources, 'icon.icns'))

  const swiftBuild = join(out, 'swift-build')
  const runtimePath = join(resources, daemonRuntimeName(env.appName))
  await installApp(resources, env, stamp, daemonBuild)
  // Whichever bun is first on PATH is the one that ships, so two builds of one
  // commit can carry different runtimes.
  const bun = (await $`which bun`.text()).trim()
  await buildDaemon(resources, daemonBuild, '@siafoundation/sia-storage-darwin-arm64')
  await $`cp ${bun} ${runtimePath}`
  await compileShared(swiftBuild)
  await compileExtension(join(appexContents, 'MacOS', 'SiaFileProvider'), swiftBuild)
  await compileAgent(join(agentContents, 'MacOS', AGENT_NAME))
  const finderAgentPath = join(contents, 'MacOS', finderAgentName(env.appName))
  cpSync(join(agentContents, 'MacOS', AGENT_NAME), finderAgentPath)
  writeFileSync(join(agentContents, 'Info.plist'), agentInfoPlist(env, stamp))

  writeFileSync(join(contents, 'Info.plist'), appInfoPlist(env, executable, stamp))
  writeFileSync(join(appexContents, 'Info.plist'), extensionInfoPlist(env, stamp))
  // Apple's own File Provider bundles carry this, and its absence correlates
  // with PluginKit declining to register the extension.
  writeFileSync(join(appexContents, 'PkgInfo'), 'XPC!')
  mkdirSync(join(appexContents, 'Resources'), { recursive: true })

  return {
    appPath,
    appexPath: join(contents, 'PlugIns', 'SiaFileProvider.appex'),
    agentPath,
    finderAgentPath,
    resourcesPath: resources,
    frameworksPath: frameworks,
    runtimePath,
  }
}

/**
 * Places the electron-vite output where Electron looks for an app.
 *
 * The stock bundle ships default_app.asar, the window that offers to open a
 * folder. Electron prefers it over Resources/app, so leaving it in place gives a
 * signed bundle that launches into the wrong program.
 */
async function installApp(
  resources: string,
  env: BuildEnv,
  stamp: Stamp,
  daemonBuild: string,
): Promise<void> {
  const built = join(root, 'out')
  if (!existsSync(built)) throw new Error(`No build at ${built}. Run bun run desktop:build.`)

  rmSync(join(resources, 'default_app.asar'), { force: true })
  const app = join(resources, 'app')
  cpSync(built, join(app, 'out'), { recursive: true })
  cpSync(join(root, 'assets'), join(app, 'assets'), { recursive: true })
  // The name keys Electron's user-data directory and single-instance lock,
  // so a shared one would make the side-by-side contexts collide: the second
  // to launch would exit as a duplicate instance of the first.
  writeFileSync(
    join(app, 'package.json'),
    `${JSON.stringify({ name: env.appBundleId, version: stamp.version, main: 'out/main/index.js' }, null, 2)}\n`,
  )
  // Written rather than hardcoded: the container and the mount both follow the
  // bundle id this build was signed with.
  writeFileSync(
    join(app, 'config.json'),
    `${JSON.stringify(
      {
        domainId: env.domainId,
        displayName: env.domainDisplay,
        extensionBundleId: env.extBundleId,
        daemonBuild,
        daemonRuntime: daemonRuntimeName(env.appName),
        finderAgent: finderAgentName(env.appName),
        ...(env.updateChannel
          ? {
              updates: {
                channel: env.updateChannel,
                asset: releaseFileName(env.appName, '{version}', 'zip'),
              },
            }
          : {}),
      },
      null,
      2,
    )}\n`,
  )
}

/**
 * Bundles the daemon's script and puts the SDK's native addon beside it. The
 * daemon ships as the Bun runtime plus this script, not a compiled binary.
 *
 * `bun build --compile` appends the JavaScript and native addons after the
 * Mach-O, and codesign leaves Bun unable to find that payload: every SDK call
 * fails with "Native addon not found". A runtime plus a script has no appended
 * payload to lose, the addon is an ordinary file, and signing the runtime is
 * signing a stock executable.
 */
export async function buildDaemon(
  resources: string,
  daemonBuild: string,
  /** The SDK's native addon package for the platform the build targets. */
  addon: string,
): Promise<void> {
  const entry = join(repoRoot, 'apps', 'cli', 'src', 'index.ts')
  const define = `SIA_DAEMON_BUILD=${JSON.stringify(daemonBuild)}`
  // One directory, not --outfile: the CLI pulls in assets Bun emits alongside
  // the script, and --outfile accepts a single output.
  await $`bun build ${entry} --target=bun --bundle --outdir ${resources} --entry-naming daemon.js --define ${define}`.cwd(
    repoRoot,
  )

  const destination = join(resources, 'node_modules', addon)
  mkdirSync(dirname(destination), { recursive: true })
  cpSync(join(repoRoot, 'node_modules', addon), destination, { recursive: true })
}

/**
 * Compiles the shared transport layer into a real module first.
 *
 * The extension does `import SiaShared`, and swiftc only resolves that against a
 * compiled module: handing every source to one invocation instead would put them
 * all in a single anonymous module and the import would not resolve. SwiftPM
 * builds the same sources as a module for the tests, so this keeps the two build
 * paths agreeing on the shape.
 */
async function compileShared(buildDir: string): Promise<void> {
  mkdirSync(buildDir, { recursive: true })
  const sources = swiftSources('Shared')
  await $`swiftc -O -parse-as-library -emit-module -emit-library -static -module-name SiaShared -emit-module-path ${join(buildDir, 'SiaShared.swiftmodule')} -o ${join(buildDir, 'libSiaShared.a')} ${sources} -target ${TARGET}`
}

/**
 * Compiles the extension.
 *
 * It has no main. The Mach-O entry is NSExtensionMain, which reads
 * NSExtensionPrincipalClass from Info.plist and serves fileproviderd. A normal
 * main keeps the process alive without connecting, so fileproviderd respawns it
 * forever, and calling NSExtensionMain from inside main is too late.
 *
 * swiftc rather than SwiftPM, which has no way to emit an .appex.
 */
async function compileExtension(destination: string, buildDir: string): Promise<void> {
  const sources = swiftSources('Ext')
  await $`swiftc -O -parse-as-library -o ${destination} ${sources} -I ${buildDir} -L ${buildDir} -lSiaShared -framework FileProvider -Xlinker -e -Xlinker _NSExtensionMain -target ${TARGET}`
}

function swiftSources(dir: string): string[] {
  const cwd = join(root, 'native', 'macos', dir)
  return [...new Bun.Glob('*.swift').scanSync({ cwd, absolute: true })]
}

/**
 * Compiles the program that registers the Finder mount.
 *
 * A bundle rather than a bare executable in `Contents/MacOS`, because the call
 * it makes is entitled and an entitlement is carried by a provisioning profile,
 * which only a bundle can embed.
 */
async function compileAgent(destination: string): Promise<void> {
  const sources = swiftSources('Agent')
  await $`swiftc -O -o ${destination} ${sources} -framework FileProvider -target ${TARGET}`
}

/** The two version keys every bundle in the app carries. */
type Stamp = { version: string; build: string }

/**
 * Names one packaging run. The app reads it from its config, the daemon has
 * it compiled in, and on launch the app checks the daemon it finds against
 * it. Local builds of one checkout share the version, build number and
 * commit, so the random suffix is what tells two of them apart.
 */
export function daemonBuildId(
  stamp: Stamp,
  commit: string,
  suffix = crypto.randomUUID().slice(0, 8),
): string {
  return `${stamp.version}+${stamp.build}.${commit}.${suffix}`
}

function agentInfoPlist(env: BuildEnv, stamp: Stamp): string {
  return plist({
    CFBundleIdentifier: `${env.appBundleId}.domain-agent`,
    CFBundleName: AGENT_NAME,
    CFBundleExecutable: AGENT_NAME,
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: stamp.version,
    CFBundleVersion: stamp.build,
    // Spawned with argv and never shown, so it must not take focus from the app
    // that spawned it.
    LSBackgroundOnly: true,
    LSMinimumSystemVersion: '13.0',
  })
}

function appInfoPlist(env: BuildEnv, executable: string, stamp: Stamp): string {
  return plist({
    CFBundleIdentifier: env.appBundleId,
    CFBundleName: env.appName,
    CFBundleExecutable: executable,
    CFBundlePackageType: 'APPL',
    CFBundleIconFile: 'icon',
    CFBundleShortVersionString: stamp.version,
    CFBundleVersion: stamp.build,
    // The app is its menu bar item; a dock tile would be noise.
    LSUIElement: true,
    // Electron's NSApplication subclass, named in its stock Info.plist. This
    // plist replaces that one, so the class has to come along.
    NSPrincipalClass: 'AtomApplication',
    LSMinimumSystemVersion: '13.0',
    // The updater hands Squirrel a feed served on 127.0.0.1. Electron's stock
    // plist allows that and this one replaces it, so it has to say so too.
    NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
  })
}

function extensionInfoPlist(env: BuildEnv, stamp: Stamp): string {
  return plist({
    CFBundleIdentifier: env.extBundleId,
    CFBundleName: 'SiaFileProvider',
    CFBundleExecutable: 'SiaFileProvider',
    CFBundlePackageType: 'XPC!',
    CFBundleShortVersionString: stamp.version,
    // The handshake version. Distinct from the bundle version: this must
    // match the daemon's build exactly, and that is the CLI's version.
    SiaDaemonVersion: DAEMON_VERSION,
    CFBundleVersion: stamp.build,
    NSExtension: {
      NSExtensionPointIdentifier: 'com.apple.fileprovider-nonui',
      // Matches the @objc name on the class. fileproviderd resolves it through
      // NSClassFromString, which cannot find a Swift-mangled symbol.
      NSExtensionPrincipalClass: 'FileProviderExtension',
      NSExtensionFileProviderSupportsEnumeration: true,
      // Without a document group fileproviderd logs "Extension doesn't have a
      // group container... Ignoring the extension" and never loads it.
      NSExtensionFileProviderDocumentGroup: env.fileProviderGroup,
      // Finder lists these in the context menu of items in the folder. The
      // identifier is the one `shareLinkAction` in Extension.swift handles.
      // Finder evaluates the rule against the selection, and this one hides
      // the action whenever a folder is selected, since a link holds files.
      NSExtensionFileProviderActions: [
        {
          NSExtensionFileProviderActionIdentifier: 'storage.sia.share-link',
          NSExtensionFileProviderActionName: 'Share Link…',
          NSExtensionFileProviderActionActivationRule:
            'fileproviderItems.@count > 0 AND SUBQUERY(fileproviderItems, $fileproviderItem, ' +
            'NOT ($fileproviderItem.contentType.identifier UTI-CONFORMS-TO "public.folder"))' +
            '.@count == fileproviderItems.@count',
        },
      ],
    },
  })
}

export function plist(value: Record<string, unknown>): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${toPlistValue(value, '')}
</plist>
`
}

function toPlistValue(value: unknown, indent: string): string {
  if (typeof value === 'boolean') return `${indent}<${value}/>`
  if (typeof value === 'string') return `${indent}<string>${escapeXml(value)}</string>`
  if (Array.isArray(value)) {
    const items = value.map((v) => toPlistValue(v, `${indent}  `)).join('\n')
    return `${indent}<array>\n${items}\n${indent}</array>`
  }
  if (typeof value !== 'object' || value === null) {
    // A number or null would fall through to Object.entries and serialise as
    // an empty <dict/>, surfacing as a broken bundle far from the bad value.
    throw new Error(`plist cannot represent ${value === null ? 'null' : typeof value}`)
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([k, v]) => `${indent}  <key>${escapeXml(k)}</key>\n${toPlistValue(v, `${indent}  `)}`)
    .join('\n')
  return `${indent}<dict>\n${entries}\n${indent}</dict>`
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

if (import.meta.main) {
  const result = await build(loadEnv())
  console.log(result.appPath)
}
