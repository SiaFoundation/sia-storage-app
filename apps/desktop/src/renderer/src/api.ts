/*
 * The preload surface, typed.
 *
 * Every read goes through `rpc` onto the daemon's reflected facade, so nothing
 * here caches or derives library state; the daemon is the only source.
 */

import type { IpcMessage } from '@siastorage/core/app'
import type { ChangeEvent } from '@siastorage/core/types'
import type { DomainState, Materializing } from './model'

export type { ChangeEvent }

export type AppInfo = {
  /** The name the Finder sidebar lists the library under. It differs per build. */
  finderName: string
  version: string
}

/**
 * Whether the app opens at login. `needs-approval` is a login item the user
 * turned off in the system's settings. On macOS only System Settings can turn
 * it back on, and on Windows the switch can.
 */
export type LoginItemStatus = 'on' | 'off' | 'needs-approval'

/** The main process's update state. Only `ready` asks anything of the user. */
export type UpdateState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'downloading'; version: string }
  | { status: 'ready'; version: string }

export type SiaApi = {
  rpc(method: string, args?: unknown[], timeoutMs?: number): Promise<unknown>
  openUrl(url: string): Promise<void>
  daemonReachable(): Promise<boolean>
  /** Whether this Mac has an account, or null when the daemon could not be asked. */
  accountState(): Promise<boolean | null>
  /** `retrying` is a daemon that could not reach the indexer and keeps trying. */
  connectDaemon(): Promise<{ connected: boolean; retrying: boolean }>
  shellStatus(): Promise<DomainState>
  /** How far the OS shell has got through writing the library out. */
  materializing(): Promise<Materializing>
  mountPath(): Promise<string | null>
  reportHeight(height: number): void
  /** Says which of its two widths the window should be: the status view's or onboarding's. */
  setLayout(layout: 'status' | 'onboarding'): void
  closeWindow(): Promise<void>
  /** Whether this window is on screen. Covered by another window still counts. */
  windowVisible(): Promise<boolean>
  /** Fires when the window has been closed, which hides it and keeps the page. */
  onWindowClosed(listener: () => void): () => void
  openWindow(): Promise<void>
  /** The files Finder asked to share, once, or null when no request is waiting. */
  takeShareRequest(): Promise<string[] | null>
  /** Fires when Finder asks to share files. Take them with `takeShareRequest`. */
  onShareRequest(listener: () => void): () => void
  copyText(text: string): Promise<void>
  appInfo(): Promise<AppInfo>
  openMount(): Promise<void>
  openIconSettings(): Promise<void>
  /** Selects a library file in its Finder window, or opens its folder if Finder has not listed it yet. */
  revealFile(fileId: string): Promise<void>
  typeIcon(extension: string): Promise<string | null>
  showMoreMenu(): Promise<void>
  quit(): Promise<void>
  /** Null in a build that cannot open at login, such as a run from source. */
  loginItemStatus(): Promise<LoginItemStatus | null>
  /** Answers with the status the system reports after the change. */
  setLoginItem(on: boolean): Promise<LoginItemStatus | null>
  updateState(): Promise<UpdateState>
  installUpdate(): Promise<void>
  onUpdate(listener: (state: UpdateState) => void): () => void
  onChange(listener: (event: ChangeEvent) => void): () => void
  onCache(listener: (message: IpcMessage) => void): () => void
  platform: string
}

declare global {
  interface Window {
    sia: SiaApi
  }
}

// Absent only if the preload failed to load or this page is open outside
// Electron, both of which are easier to read here than at the first call.
if (!window.sia) throw new Error('The preload bridge did not load')

export const sia = window.sia
