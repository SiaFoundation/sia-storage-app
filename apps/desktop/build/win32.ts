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
 * x64 only, because the SDK publishes no win32-arm64 addon. Windows on ARM
 * runs the x64 build under emulation. It runs on Windows only: Electron's
 * Windows build and the x64 Bun that ships come from the machine building it,
 * a Windows CI runner or the sim VM.
 */

import { $ } from 'bun'
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_VERSION, buildDaemon, daemonBuildId, daemonRuntimeName } from './darwin'
import { type WindowsIdentity, windowsIdentity } from './env'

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
 * The app's `config.json`, which `src/main/config.ts` reads. It names no
 * update channel: Electron's updater on Windows is Squirrel.Windows, which
 * takes a different feed from the macOS one `updates.ts` serves.
 */
export function windowsConfig(identity: WindowsIdentity, daemonBuild: string) {
  return {
    domainId: identity.domainId,
    displayName: identity.domainDisplay,
    extensionBundleId: identity.extBundleId,
    daemonBuild,
    daemonRuntime: windowsRuntimeName(identity.appName),
    provider: 'provider.js',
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
  if (header.byteLength < 0x40 || view.getUint16(0, true) !== 0x5a4d) return null
  const pe = view.getUint32(0x3c, true)
  if (pe + 6 > header.byteLength || view.getUint32(pe, true) !== 0x00004550) return null
  const machine = view.getUint16(pe + 4, true)
  if (machine === 0x8664) return 'x64'
  if (machine === 0xaa64) return 'arm64'
  if (machine === 0x014c) return 'x86'
  return 'other'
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
  // The Bun running this build is the runtime that ships, as `which bun` is on macOS.
  assertX64(process.execPath)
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
  cpSync(process.execPath, runtime)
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

  return { appDir, executable, version }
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
 * "Electron" or "Bun". rcedit is vendored by electron-winstaller.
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
  const rcedit = join(repoRoot, 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe')
  const strings: Record<string, string> = {
    FileDescription: values.description,
    ProductName: values.productName,
    CompanyName: PUBLISHER,
    LegalCopyright: `Copyright ${new Date().getUTCFullYear()} ${PUBLISHER}`,
    OriginalFilename: basename(executable),
    InternalName: values.description,
  }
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
  await $`${rcedit} ${args}`
}

if (import.meta.main) {
  const context = process.argv[2] ?? process.env.SIA_CONTEXT ?? 'dev'
  const result = await buildWindows(windowsIdentity(context))
  console.log(result.appDir)
}
