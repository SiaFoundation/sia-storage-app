/**
 * Build Cache Utilities
 *
 * Build caching for the dev script, whose simulator and emulator builds `bun sim` also installs.
 *
 * How it works:
 * - Computes a hash from files that affect native builds (package.json, plugins, etc.)
 * - Each build target (ios-sim, ios-device, android, and the release variants) has its own cache
 * - Skips rebuild if hash matches and artifacts exist
 * - Cache stored in .build-cache/ directory (survives rimraf ios/android)
 */

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Glob } from 'bun'

// Project paths
export const PROJECT_ROOT = join(import.meta.dir, '..')
export const BUILD_CACHE_DIR = join(PROJECT_ROOT, '.build-cache')

// Build targets - each has isolated cache
// Note: Android emulator and device share the same build (same APK works for both)
export type BuildTarget =
  | 'ios-sim' // iOS Simulator builds (debug)
  | 'ios-device' // iOS real device builds (debug)
  | 'ios-device-release' // iOS real device builds (release, standalone)
  | 'android' // Android builds (emulator and device share same APK, debug)
  | 'android-release' // Android release builds (standalone)

// Get paths for a specific build target
export function getTargetPaths(target: BuildTarget) {
  const targetDir = join(BUILD_CACHE_DIR, target)
  return {
    dir: targetDir,
    hashFile: join(targetDir, 'build-hash'),
    derivedData: join(targetDir, 'DerivedData'),
    buildLog: join(targetDir, 'build.log'),
  }
}

/**
 * Compute hash from all files that affect native builds. An iOS target's hash
 * also covers the active Xcode, since a build made with an older SDK installs
 * and runs on a newer simulator and hides what the new SDK changed, such as
 * iOS 27 refusing to launch an app without a UIScene life cycle.
 */
export function computeBuildHash(target?: BuildTarget): string {
  // Core config files that affect native builds. variants.js feeds app.config.js
  // (app identity per build variant), so a change there must bust the cache too.
  const coreFiles = ['package.json', 'app.config.js', 'variants.js', 'eas.json']

  // The workspace's lockfile and the patches it applies live at the repo root.
  // A dependency's native code changes with either, and a patched native
  // module, such as react-native-screens, would otherwise reuse a build made
  // without its patch.
  const rootFiles = [
    '../../package.json',
    '../../bun.lock',
    ...Array.from(new Glob('patches/*.patch').scanSync({ cwd: join(PROJECT_ROOT, '../..') }))
      .sort()
      .map((f) => `../../${f}`),
  ]

  // Find all plugin files (custom native code)
  const pluginGlob = new Glob('plugins/*.js')
  const pluginFiles = Array.from(pluginGlob.scanSync({ cwd: PROJECT_ROOT })).sort()

  // Local expo modules ship native code the build embeds; if they didn't feed
  // the hash, an edit there would silently reinstall a stale build.
  const moduleFiles = [
    'modules/*/android/src/main/**/*.kt',
    'modules/*/android/src/main/**/*.java',
    'modules/*/android/src/main/AndroidManifest.xml',
    'modules/*/android/build.gradle',
    'modules/*/ios/**/*.swift',
    'modules/*/ios/*.podspec',
    'modules/*/expo-module.config.json',
    'modules/*/package.json',
  ]
    .flatMap((pattern) => Array.from(new Glob(pattern).scanSync({ cwd: PROJECT_ROOT })))
    .sort()

  const allFiles = [...coreFiles, ...rootFiles, ...pluginFiles, ...moduleFiles]
  const content = allFiles
    .map((f) => {
      const path = join(PROJECT_ROOT, f)
      // Path prefixed so a rename or a new empty file busts the hash too.
      return existsSync(path) ? `${f}\0${readFileSync(path, 'utf-8')}` : f
    })
    .join('')

  const xcode = target?.startsWith('ios') ? `\0xcode\0${activeXcode()}` : ''
  return createHash('md5')
    .update(content + xcode)
    .digest('hex')
    .slice(0, 12)
}

/** `xcodebuild -version`, naming the Xcode and its build, or '' without one. */
function activeXcode(): string {
  const result = Bun.spawnSync(['xcodebuild', '-version'], { stderr: 'ignore' })
  return result.success ? result.stdout.toString().trim() : ''
}

/**
 * Check if a rebuild is needed for the given target.
 * Returns [needed, reason] tuple.
 */
export function needsRebuild(
  target: BuildTarget,
  options: { forceRebuild?: boolean } = {},
): [boolean, string] {
  if (options.forceRebuild) {
    return [true, '--rebuild flag specified']
  }

  const paths = getTargetPaths(target)
  const currentHash = computeBuildHash(target)

  // Check if cache directory exists
  if (!existsSync(paths.dir)) {
    return [true, 'no build cache found']
  }

  // Check if hash file exists
  if (!existsSync(paths.hashFile)) {
    return [true, 'build hash not found']
  }

  // Check if hash matches
  const savedHash = readFileSync(paths.hashFile, 'utf-8').trim()
  if (savedHash !== currentHash) {
    return [true, `hash changed (${savedHash} -> ${currentHash})`]
  }

  // Check if build artifacts exist
  const platform = target.includes('ios') ? 'ios' : 'android'

  if (platform === 'ios') {
    // Check for DerivedData with built app
    if (!existsSync(paths.derivedData)) {
      return [true, 'DerivedData not found']
    }
  } else {
    // Android: check for APK in standard location
    const apkVariant = target === 'android-release' ? 'release' : 'debug'
    const apkDir = join(PROJECT_ROOT, `android/app/build/outputs/apk/${apkVariant}`)
    if (!existsSync(apkDir)) {
      return [true, 'no Android APK found']
    }
  }

  // Check platform source directory exists (needed for build)
  const platformDir = join(PROJECT_ROOT, platform)
  if (!existsSync(platformDir)) {
    return [true, `${platform}/ directory not found (run prebuild)`]
  }

  return [false, `hash matches (${currentHash})`]
}

/**
 * Save build hash after successful build.
 */
export function saveBuildHash(target: BuildTarget): void {
  const paths = getTargetPaths(target)
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(paths.hashFile, computeBuildHash(target))
}

/**
 * Ensure the build cache directory exists.
 */
export function ensureCacheDir(target: BuildTarget): void {
  const paths = getTargetPaths(target)
  mkdirSync(paths.dir, { recursive: true })
}

/**
 * Write to build log file (instead of flooding stdout).
 */
export function writeBuildLog(target: BuildTarget, content: string, append = false): void {
  const paths = getTargetPaths(target)
  mkdirSync(paths.dir, { recursive: true })
  if (append && existsSync(paths.buildLog)) {
    appendFileSync(paths.buildLog, content)
  } else {
    writeFileSync(paths.buildLog, content)
  }
}

/**
 * Append to build log file (efficient streaming).
 */
export function appendBuildLog(target: BuildTarget, content: string): void {
  const paths = getTargetPaths(target)
  appendFileSync(paths.buildLog, content)
}

/**
 * Get the last N lines from build log (for error display).
 */
export function getBuildLogTail(target: BuildTarget, lines = 50): string {
  const paths = getTargetPaths(target)
  if (!existsSync(paths.buildLog)) return ''
  const content = readFileSync(paths.buildLog, 'utf-8')
  return content.split('\n').slice(-lines).join('\n')
}

/**
 * Save build duration after a successful build.
 */
export function saveBuildDuration(target: BuildTarget, durationMs: number): void {
  const paths = getTargetPaths(target)
  const durationFile = join(paths.dir, 'build-duration')
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(durationFile, String(durationMs))
}

/**
 * Load previous build duration for time estimates.
 * Returns null if no previous duration exists.
 */
export function loadBuildDuration(target: BuildTarget): number | null {
  const paths = getTargetPaths(target)
  const durationFile = join(paths.dir, 'build-duration')
  if (!existsSync(durationFile)) return null
  const content = readFileSync(durationFile, 'utf-8').trim()
  const duration = parseInt(content, 10)
  return Number.isNaN(duration) ? null : duration
}
