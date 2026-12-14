/*
 * Assembles the Windows app folder around Electron's stock win32-x64 build.
 *
 * The folder is what an installer copies to a PC: the Electron executable
 * renamed and stamped with the app's name, icon and version, the
 * electron-vite bundles under `resources/app`, and beside them the daemon
 * and the File Explorer provider, each a script for the Bun runtime that
 * ships as `<app name> Sync.exe`, with the SDK's native addon and the C shim
 * the provider compiles at startup.
 *
 * `makeInstaller` wraps the folder in a Squirrel.Windows installer: Setup.exe,
 * which installs per user under `%LOCALAPPDATA%`, and the full package and
 * release list an installed app can later update from.
 *
 * x64 only, because the SDK publishes no win32-arm64 addon. Windows on ARM
 * runs the x64 build under emulation. It runs on Windows only: Electron's
 * Windows build and the x64 Bun that ships come from the machine building it,
 * a Windows CI runner or the sim VM.
 */

import { $ } from 'bun'
import { parseArgs } from 'node:util'
import {
  closeSync,
  cpSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWindowsInstaller } from 'electron-winstaller'
import { APP_VERSION, buildDaemon, daemonBuildId, daemonRuntimeName } from './darwin'
import { type WindowsIdentity, windowsIdentity } from './env'
import { azureSigner, type Signer, signFolder } from './windowsSign'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = join(root, '..', '..')

export const WINDOWS_ARCH = 'x64'
const ADDON = '@siafoundation/sia-storage-win32-x64-msvc'
const PUBLISHER = 'The Sia Foundation'

/** The app's executable: `Sia Storage Beta` runs as `SiaStorageBeta.exe`, as its macOS executable is named. */
export function windowsExecutableName(appName: string): string {
  return `${appName.replace(/\s+/g, '')}.exe`
}

/**
 * The Squirrel package id, which names the install folder under
 * `%LOCALAPPDATA%`, the package file and the AppUserModelID. NuGet allows no
 * spaces in it. Squirrel takes a process as its package's when the process's
 * path starts with `%LOCALAPPDATA%\<id>`, with no separator after it, and
 * kills those on every install and uninstall. So no id may begin another:
 * `SiaStorage` would take the beta's processes in `SiaStorageBeta`, and the
 * `App` suffix keeps the four contexts apart.
 */
export function squirrelPackageName(appName: string): string {
  return `${appName.replace(/\s+/g, '')}App`
}

/**
 * The AppUserModelID Squirrel gives the Start menu shortcut it creates,
 * `com.squirrel.<package>.<executable without .exe>`. The app sets the same
 * one, so Windows attributes its notifications to that shortcut.
 */
export function windowsAppUserModelId(appName: string): string {
  const exe = windowsExecutableName(appName).replace(/\.exe$/, '')
  return `com.squirrel.${squirrelPackageName(appName)}.${exe}`
}

/**
 * The files a release attaches for one Windows app. Setup.exe and the release
 * list carry the app's name and version as the macOS files do, so the beta
 * and the shipping app attached to one stable release keep apart. The package
 * keeps the name Squirrel gives it, `<package>-<version>-full.nupkg` with
 * `squirrelVersion`, because the release list names it.
 */
export function windowsReleaseFiles(appName: string, version: string) {
  const base = `${appName.replace(/\s+/g, '-')}-${version}-${WINDOWS_ARCH}`
  return {
    setup: `${base}-setup.exe`,
    releases: `${base}-RELEASES`,
    nupkg: `${squirrelPackageName(appName)}-${squirrelVersion(version)}-full.nupkg`,
  }
}

/**
 * The version Squirrel's package carries. NuGet allows no dots in a
 * prerelease, and Squirrel orders prereleases as NuGet's SemVer 1.0 does, by
 * comparing them as text, so `rc10` would sort below `rc9` and an install of
 * rc.9 would refuse rc.10 as older. Each number in the prerelease is padded to
 * four digits instead, so `1.2.0-rc.3` is `1.2.0-rc0003`.
 */
export function squirrelVersion(version: string): string {
  const [main, ...prerelease] = version.split('+')[0]!.split('-')
  if (prerelease.length === 0) return main!
  const parts = prerelease.join('-').split('.')
  for (const part of parts) {
    if (/^\d{5,}$/.test(part)) throw new Error(`${version} has a prerelease number past 9999`)
  }
  return `${main}-${parts.map((part) => (/^\d+$/.test(part) ? part.padStart(4, '0') : part)).join('')}`
}

/**
 * The Bun runtime's file name, which is the daemon's and the provider's
 * process name in Task Manager's Details tab.
 */
export function windowsRuntimeName(appName: string): string {
  return `${daemonRuntimeName(appName)}.exe`
}

/** The icon in assets/icons. The beta has its own, as on macOS, and dev, test and the shipping app share one. */
export function windowsAppIcon(appBundleId: string): string {
  return appBundleId.endsWith('.beta') ? 'windows-beta.ico' : 'windows.ico'
}

/**
 * The four numbers Windows keeps as a file version, each 0 to 65535. A
 * prerelease suffix has no place in them, so `1.2.0-rc.3` with build 41 is
 * `1.2.0.41`, and the product version string carries the full version.
 */
export function windowsFileVersion(version: string, build: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)(-|$)/.exec(version)
  if (!match) throw new Error(`Not a version: ${version}`)
  const parts = [match[1]!, match[2]!, match[3]!, build]
  for (const part of parts) {
    if (!/^\d+$/.test(part) || Number(part) > 65535) {
      throw new Error(
        `Each part of a Windows file version is 0 to 65535, not ${part} in ${version}+${build}`,
      )
    }
  }
  return parts.map(Number).join('.')
}

/**
 * The app's `config.json`, which `src/main/config.ts` reads. An app with an
 * update channel reads its own release list from each release.
 */
export function windowsConfig(identity: WindowsIdentity, daemonBuild: string) {
  const { updateChannel, appName } = identity
  return {
    domainId: identity.domainId,
    displayName: identity.domainDisplay,
    extensionBundleId: identity.extBundleId,
    daemonBuild,
    daemonRuntime: windowsRuntimeName(identity.appName),
    provider: 'provider.js',
    appUserModelId: windowsAppUserModelId(identity.appName),
    ...(updateChannel
      ? {
          updates: {
            channel: updateChannel,
            asset: windowsReleaseFiles(appName, '{version}').releases,
          },
        }
      : {}),
  }
}

/**
 * The machine a PE executable is built for, read from its COFF header, or
 * null when the bytes are not a PE image. Electron's install script fetches
 * the build for the architecture of the runtime running it, and the Bun
 * running this build is the runtime that ships, so on Windows on ARM either
 * can be arm64, which the SDK has no addon for.
 */
export function peMachine(header: Uint8Array): 'x64' | 'arm64' | 'x86' | 'other' | null {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
  const pe = peOffset(view)
  if (pe === null) return null
  const machine = view.getUint16(pe + 4, true)
  if (machine === 0x8664) return 'x64'
  if (machine === 0xaa64) return 'arm64'
  if (machine === 0x014c) return 'x86'
  return 'other'
}

/** Where the DOS header says the PE signature is, or null when the bytes are not a PE image. */
function peOffset(view: DataView): number | null {
  if (view.byteLength < 0x40 || view.getUint16(0, true) !== 0x5a4d) return null
  const pe = view.getUint32(0x3c, true)
  if (pe + 6 > view.byteLength || view.getUint32(pe, true) !== 0x00004550) return null
  return pe
}

/**
 * Removes a PE32+ executable's Authenticode signature, and leaves an unsigned
 * one as it is. bun.exe ships signed by its maker, and rcedit, rewriting the
 * resources, drops the signature's bytes from the end of the file but keeps
 * the certificate table entry pointing at them, past the new end. A signer
 * then refuses the stamped file with 0x800700C1, ERROR_BAD_EXE_FORMAT. The
 * certificate table is the optional header's data directory 4, the one entry
 * whose first field is a file offset rather than an RVA, and it sits at the
 * end of the file, so removing it is zeroing the entry and cutting the file at
 * that offset, as `signtool remove /s` does.
 */
export function removeSignature(path: string): void {
  const header = new Uint8Array(4096)
  const fd = openSync(path, 'r+')
  try {
    const read = readSync(fd, header, 0, header.length, 0)
    const view = new DataView(header.buffer, 0, read)
    const pe = peOffset(view)
    // The optional header follows the 4-byte signature and the 20-byte COFF header.
    const optional = pe === null ? null : pe + 24
    if (optional === null || optional + 2 > read) throw new Error(`${path} is not a PE image`)
    const magic = view.getUint16(optional, true)
    if (magic !== 0x20b) {
      throw new Error(
        `${path} is not a PE32+ image (optional header magic 0x${magic.toString(16)})`,
      )
    }
    // PE32+ keeps NumberOfRvaAndSizes at 108 and the data directories from 112, 8 bytes each.
    const entry = optional + 112 + 4 * 8
    if (entry + 8 > read) throw new Error(`${path} has a PE header cut short`)
    if (view.getUint32(optional + 108, true) <= 4) return
    const offset = view.getUint32(entry, true)
    const size = view.getUint32(entry + 4, true)
    if (offset === 0 && size === 0) return
    const length = fstatSync(fd).size
    if (offset + size !== length) {
      throw new Error(
        `${path} has its certificate table at ${offset}, ${size} bytes long, which is not the end of the file at ${length}`,
      )
    }
    writeSync(fd, new Uint8Array(8), 0, 8, entry)
    ftruncateSync(fd, offset)
  } finally {
    closeSync(fd)
  }
}

function assertX64(path: string): void {
  const header = new Uint8Array(4096)
  const fd = openSync(path, 'r')
  try {
    readSync(fd, header, 0, header.length, 0)
  } finally {
    closeSync(fd)
  }
  const machine = peMachine(header)
  if (machine !== WINDOWS_ARCH) {
    throw new Error(`${path} is built for ${machine ?? 'no machine'}, and the app is x64 only`)
  }
}

export type WindowsBuildOptions = {
  /** The app's version. A release passes the tag's version; package.json otherwise. */
  version?: string
  /** The CI run number, the last part of the file version, so two builds of one tag differ. */
  buildNumber?: string
  /** Signs each executable, DLL and addon once the folder is assembled. */
  sign?: Signer | null
  /**
   * The x64 bun.exe that ships as the sync program, the Bun running this
   * build unless another is named. sim names one to run the app under
   * another Bun version. The Bun running the build still bundles the daemon
   * and the provider, whichever Bun ships.
   */
  runtime?: string
  /**
   * Whether the build runs the provider's `check` with the shipped runtime.
   * Sim turns it off for every build it installs, since a runtime that fails
   * the check would stop the build, and sim builds one on purpose to show the
   * failure in its scenarios.
   */
  checkProvider?: boolean
}

export type WindowsBuildResult = {
  /** The folder an installer copies. */
  appDir: string
  /** The app's executable in it. */
  executable: string
  version: string
}

export async function buildWindows(
  identity: WindowsIdentity,
  options: WindowsBuildOptions = {},
): Promise<WindowsBuildResult> {
  if (process.platform !== 'win32') {
    throw new Error(
      'The Windows app is built on Windows, from the Windows builds of Electron and Bun',
    )
  }
  const version = options.version ?? APP_VERSION
  const build = options.buildNumber ?? '1'
  const fileVersion = windowsFileVersion(version, build)
  const commit = (await $`git rev-parse --short HEAD`.cwd(repoRoot).nothrow().text()).trim()
  const daemonBuild = daemonBuildId({ version, build }, commit || 'nogit')

  const electron = join(repoRoot, 'node_modules', 'electron', 'dist')
  if (!existsSync(join(electron, 'electron.exe'))) {
    throw new Error(`No Electron at ${electron}. Run bun run desktop:setup.`)
  }
  assertX64(join(electron, 'electron.exe'))
  // The Bun running this build is the runtime that ships unless the options
  // name another, as `which bun` is on macOS.
  const shippedRuntime = options.runtime ?? process.execPath
  assertX64(shippedRuntime)
  console.log('Bundling…')
  await $`bun run build`.cwd(root)
  const built = join(root, 'out')

  const appDir = join(root, 'dist', 'win32', identity.appName)
  rmSync(appDir, { recursive: true, force: true })
  mkdirSync(dirname(appDir), { recursive: true })
  cpSync(electron, appDir, { recursive: true })

  const executable = join(appDir, windowsExecutableName(identity.appName))
  renameSync(join(appDir, 'electron.exe'), executable)
  const resources = join(appDir, 'resources')
  // Electron's placeholder app, the window offering to open a folder, which it
  // falls back to when resources/app is missing.
  rmSync(join(resources, 'default_app.asar'), { force: true })

  const app = join(resources, 'app')
  cpSync(built, join(app, 'out'), { recursive: true })
  cpSync(join(root, 'assets'), join(app, 'assets'), { recursive: true })
  // The name keys Electron's user-data directory, its single-instance lock
  // and the build variant `src/main/paths.ts` reads, as on macOS.
  writeFileSync(
    join(app, 'package.json'),
    `${JSON.stringify({ name: identity.appBundleId, version, main: 'out/main/index.js' }, null, 2)}\n`,
  )
  writeFileSync(
    join(app, 'config.json'),
    `${JSON.stringify(windowsConfig(identity, daemonBuild), null, 2)}\n`,
  )

  const runtime = join(resources, windowsRuntimeName(identity.appName))
  await buildDaemon(resources, daemonBuild, ADDON)
  cpSync(shippedRuntime, runtime)
  await buildProvider(resources)

  const icon = join(root, 'assets', 'icons', windowsAppIcon(identity.appBundleId))
  await stamp(executable, {
    icon,
    fileVersion,
    productVersion: version,
    description: identity.appName,
    productName: identity.appName,
  })
  await stamp(runtime, {
    icon,
    fileVersion,
    productVersion: version,
    description: daemonRuntimeName(identity.appName),
    productName: identity.appName,
  })
  // After stamping, which rewrites both executables and would void a signature.
  if (options.sign) await signFolder(appDir, options.sign)
  // The provider compiles `shim.c` with the runtime's own C compiler each
  // time it starts, and a runtime that cannot leaves the app with no folder
  // and nothing else wrong. The one that ships does it here, unless the
  // build is told not to. That covers the architecture of the machine that
  // builds, so a build on x64 says nothing of ARM Windows, where the same x64
  // runtime runs emulated and the compiler in Bun 1.3.14 fails. The release
  // workflow installs the app on an ARM runner for that
  // (`windowsInstallCheck.ts`).
  if (options.checkProvider !== false) await $`${runtime} ${join(resources, 'provider.js')} check`

  return { appDir, executable, version }
}

/** The files a release attaches for one Windows app. */
export type WindowsInstaller = {
  setup: string
  nupkg: string
  releases: string
}

/**
 * Packs the app folder with Squirrel. The package carries no deltas, since a
 * delta needs the previous release's package on this machine. electron-winstaller
 * reads defaults from the app's package.json, and every field it would take
 * from there is given here instead.
 */
export async function makeInstaller(
  identity: WindowsIdentity,
  build: WindowsBuildResult,
  options: {
    /**
     * A vendor folder from `squirrelSigningVendor`, for Squirrel to sign the
     * executables it makes, Setup.exe among them, with. Unsigned without one.
     */
    signingVendor?: string | null
    /** Squirrel's packer, which runs only on Windows. Tests stand in for it. */
    pack?: typeof createWindowsInstaller
    outDir?: string
  } = {},
): Promise<WindowsInstaller> {
  const { signingVendor, pack = createWindowsInstaller } = options
  const files = windowsReleaseFiles(identity.appName, build.version)
  const out = options.outDir ?? join(root, 'dist', 'win32', `${identity.appName} installer`)
  rmSync(out, { recursive: true, force: true })
  const icon = windowsAppIcon(identity.appBundleId)
  await pack({
    appDirectory: build.appDir,
    outputDirectory: out,
    name: squirrelPackageName(identity.appName),
    exe: windowsExecutableName(identity.appName),
    title: identity.appName,
    description: identity.appName,
    authors: PUBLISHER,
    owners: PUBLISHER,
    version: squirrelVersion(build.version),
    setupExe: files.setup,
    setupIcon: join(root, 'assets', 'icons', icon),
    // Settings > Apps fetches the icon from a URL when the app is installed,
    // and shows Electron's otherwise.
    iconUrl: `https://raw.githubusercontent.com/SiaFoundation/sia-storage-app/main/apps/desktop/assets/icons/${icon}`,
    noMsi: true,
    noDelta: true,
    ...(signingVendor
      ? { vendorDirectory: signingVendor, signWithParams: SQUIRREL_SIGN_PARAMS }
      : {}),
  })
  const setup = join(out, files.setup)
  const nupkg = join(out, files.nupkg)
  const releases = join(out, files.releases)
  for (const file of [setup, nupkg, join(out, 'RELEASES')]) {
    if (!existsSync(file)) throw new Error(`Squirrel wrote no ${file}`)
  }
  renameSync(join(out, 'RELEASES'), releases)
  return { setup, nupkg, releases }
}

/**
 * The Windows half of `release.ts`: the app folder and its installer, signed
 * when the environment names the certificate.
 */
export async function windowsRelease(input: {
  context: string
  version: string
  buildNumber?: string
  environment: Record<string, string | undefined>
  runtime?: string
  checkProvider?: boolean
}): Promise<WindowsInstaller> {
  const identity = windowsIdentity(input.context, input.environment)
  // Read before the build, so a partial set of signing variables fails in seconds.
  const sign = azureSigner(input.environment)
  console.log(sign ? 'Signing with the Azure Key Vault certificate.' : 'Building unsigned.')
  const build = await buildWindows(identity, {
    version: input.version,
    buildNumber: input.buildNumber,
    sign,
    runtime: input.runtime,
    checkProvider: input.checkProvider,
  })
  console.log('Packing the installer…')
  const signingVendor = sign ? await squirrelSigningVendor() : null
  return makeInstaller(identity, build, { signingVendor })
}

/**
 * Squirrel passes this to signtool.exe ahead of each file. The signtool
 * `squirrelSigningVendor` writes ignores it, and Squirrel signs only when
 * it is set.
 */
const SQUIRREL_SIGN_PARAMS = '/azure-key-vault'

/**
 * A copy of electron-winstaller's vendor folder, where Squirrel's packer runs
 * from and finds signtool.exe, with `squirrelSigntool.ts` compiled in as
 * signtool.exe. Without it Squirrel's Update.exe and the launcher the Start
 * menu shortcut and the login item start stay unsigned, and on a PC with
 * Smart App Control on, Windows can block them.
 */
async function squirrelSigningVendor(): Promise<string> {
  const vendor = join(root, 'dist', 'win32', 'squirrel-vendor')
  rmSync(vendor, { recursive: true, force: true })
  cpSync(join(repoRoot, 'node_modules', 'electron-winstaller', 'vendor'), vendor, {
    recursive: true,
  })
  const signtool = join(vendor, 'signtool.exe')
  rmSync(signtool)
  await $`${process.execPath} build --compile ${join(root, 'build', 'squirrelSigntool.ts')} --outfile ${signtool}`.cwd(
    root,
  )
  return vendor
}

/**
 * Bundles the provider to one script beside the daemon's. It compiles
 * `shim.c` with Bun's `cc` when it connects, finding it by `import.meta.dir`,
 * which in the bundle is `resources`, so the shim goes there too.
 */
async function buildProvider(resources: string): Promise<void> {
  const source = join(root, 'native', 'windows', 'provider')
  await $`bun build ${join(source, 'main.ts')} --target=bun --bundle --outdir ${resources} --entry-naming provider.js`.cwd(
    repoRoot,
  )
  cpSync(join(source, 'shim.c'), join(resources, 'shim.c'))
}

/**
 * Writes the icon and the version resource Windows shows for an executable:
 * File Explorer's Details tab, Task Manager's process names and the
 * notification settings all read `FileDescription`, which is otherwise
 * "Electron" or "Bun". rcedit is vendored by electron-winstaller. Before it
 * runs, `removeSignature` takes off any signature the executable came with,
 * which rcedit would leave broken and the build's signer would then refuse.
 */
async function stamp(
  executable: string,
  values: {
    icon: string
    fileVersion: string
    productVersion: string
    description: string
    productName: string
  },
): Promise<void> {
  const strings: Record<string, string> = {
    FileDescription: values.description,
    ProductName: values.productName,
    CompanyName: PUBLISHER,
    LegalCopyright: `Copyright ${new Date().getUTCFullYear()} ${PUBLISHER}`,
    OriginalFilename: basename(executable),
    InternalName: values.description,
  }
  const rcedit = join(repoRoot, 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe')
  const args = [
    executable,
    '--set-icon',
    values.icon,
    '--set-file-version',
    values.fileVersion,
    '--set-product-version',
    values.productVersion,
    ...Object.entries(strings).flatMap(([key, value]) => ['--set-version-string', key, value]),
  ]
  removeSignature(executable)
  await $`${rcedit} ${args}`
}

/**
 * `bun run build/win32.ts [context] [--runtime <bun.exe>] [--no-provider-check]`,
 * the options `WindowsBuildOptions` describes.
 */
export function windowsBuildArgs(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      runtime: { type: 'string' },
      'no-provider-check': { type: 'boolean' },
    },
    allowPositionals: true,
  })
  if (positionals.length > 1) throw new Error(`Takes one context, not ${positionals.join(' ')}`)
  return {
    context: positionals[0],
    runtime: values.runtime,
    checkProvider: !values['no-provider-check'],
  }
}

if (import.meta.main) {
  const args = windowsBuildArgs(process.argv.slice(2))
  const installer = await windowsRelease({
    context: args.context ?? process.env.SIA_CONTEXT ?? 'dev',
    version: APP_VERSION,
    environment: process.env,
    runtime: args.runtime,
    checkProvider: args.checkProvider,
  })
  console.log(`\nInstaller: ${installer.setup}`)
}
