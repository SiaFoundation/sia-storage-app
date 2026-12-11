/*
 * The only place the main process branches on which OS it is running on.
 *
 * What differs by OS is the storage-provider shell behind the file manager
 * folder, the windows' chrome, the words the copy uses, how the logs open,
 * and the settings page for login items. Everything downstream takes what
 * these functions return and never asks which platform it came from, so
 * adding a platform is new modules plus a line in each function here.
 */

import { darwinChrome } from './darwinChrome'
import { createDarwinIntegration } from './darwin'
import { openLogs as openDarwinLogs } from './darwinLogs'
import { standardChrome } from './standardChrome'
import { openLogs as openStandardLogs } from './standardLogs'
import { createUnmountedIntegration } from './unmounted'
import { createWindowsIntegration } from './win32'
import { type PlatformTerms, platformTerms } from '../../shared/platformTerms'
import type { PlatformIntegration, WindowChrome } from './types'

export type { PlatformIntegration, ShellConfig, ShellState, WindowChrome } from './types'

export function createPlatformIntegration(): PlatformIntegration {
  if (process.platform === 'darwin') return createDarwinIntegration()
  if (process.platform === 'win32') return createWindowsIntegration()
  return createUnmountedIntegration()
}

/**
 * Where the OS lists the apps that open at login, for the app's switch to
 * send a person to. Null where the app does not offer the switch yet.
 */
export function loginItemSettingsUrl(): string | null {
  if (process.platform === 'darwin')
    return 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension'
  if (process.platform === 'win32') return 'ms-settings:startupapps'
  return null
}

/**
 * The settings page where a person can keep the app's tray icon in sight.
 * Windows puts a new app's notification area icon behind the ^ arrow, and
 * only the person can bring it out, which Windows 11 offers in the system
 * tray icons section of this page. Null where the app has no page to send
 * them to.
 */
export function iconSettingsUrl(): string | null {
  return process.platform === 'win32' ? 'ms-settings:taskbar' : null
}

export function windowChrome(): WindowChrome {
  return process.platform === 'darwin' ? darwinChrome : standardChrome
}

/**
 * The words the main process's copy uses. The windows build the same terms
 * from the platform name the preload bridge gives them.
 */
export function copyTerms(): PlatformTerms {
  return platformTerms(process.platform)
}

/** Opens the app's logs for a person to read. */
export function openLogs(): Promise<void> {
  return process.platform === 'darwin' ? openDarwinLogs() : openStandardLogs()
}
