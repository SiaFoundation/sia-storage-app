/*
 * The contextBridge surface.
 *
 * The renderer gets these functions and nothing else. No Node, no ipcRenderer,
 * no require. `rpc` reaches the daemon's facade, the same one the CLI calls.
 */

import type { IpcMessage } from '@siastorage/core/app'
import type { ChangeEvent } from '@siastorage/core/types'
import { contextBridge, ipcRenderer } from 'electron'

/** One cache mutation the daemon made, replayed by a client holding its own. */
export type CacheMessage = IpcMessage

const api = {
  /** Calls a reflected AppService method, e.g. `ds:settings:getIndexerURL`. */
  rpc: (method: string, args: unknown[] = [], timeoutMs?: number) =>
    ipcRenderer.invoke('rpc', method, args, timeoutMs),

  /** Opens a link in the browser. Web schemes only, checked in the main process. */
  openUrl: (url: string) => ipcRenderer.invoke('open:url', url),

  daemonReachable: () => ipcRenderer.invoke('shell:daemon'),
  accountState: () => ipcRenderer.invoke('account:state'),
  /** Asks the daemon to wire an SDK from a key stored since it started. */
  connectDaemon: () => ipcRenderer.invoke('daemon:connect'),
  shellStatus: () => ipcRenderer.invoke('shell:status'),
  materializing: () => ipcRenderer.invoke('shell:materializing'),
  mountPath: () => ipcRenderer.invoke('shell:mountPath'),

  /** Reports the height the content needs, so the popover can size to it. */
  reportHeight: (height: number) => ipcRenderer.send('window:height', height),
  /** Says which of its two widths the window should be: the status view's or onboarding's. */
  setLayout: (layout: 'status' | 'onboarding') => ipcRenderer.send('window:layout', layout),

  closeWindow: () => ipcRenderer.invoke('window:close'),
  /** Whether this window is on screen. Covered by another window still counts. */
  windowVisible: () => ipcRenderer.invoke('window:visible'),
  /** Fires when the window has been closed, which hides it and keeps the page. */
  onWindowClosed: (listener: () => void) => {
    const handler = () => listener()
    ipcRenderer.on('window:closed', handler)
    return () => ipcRenderer.removeListener('window:closed', handler)
  },
  /** Shows the main window, from the popover that summarizes it. */
  openWindow: () => ipcRenderer.invoke('window:open'),
  /** The files Finder asked to share, once, or null when no request is waiting. */
  takeShareRequest: (): Promise<string[] | null> => ipcRenderer.invoke('share:take'),
  /** Fires when Finder asks to share files. Take them with `takeShareRequest`. */
  onShareRequest: (listener: () => void) => {
    const handler = () => listener()
    ipcRenderer.on('share:requested', handler)
    return () => ipcRenderer.removeListener('share:requested', handler)
  },
  copyText: (text: string) => ipcRenderer.invoke('clipboard:write', text),
  /** What this build is called in Finder, and its version. */
  appInfo: () => ipcRenderer.invoke('app:info'),

  openMount: () => ipcRenderer.invoke('open:mount'),
  /** Opens the system's settings page for keeping the tray icon in sight, where it has one. */
  openIconSettings: () => ipcRenderer.invoke('open:iconSettings'),
  /** Selects a library file in its Finder window, by id. */
  revealFile: (fileId: string) => ipcRenderer.invoke('open:reveal', fileId),
  /** The icon macOS draws for files with this extension, as a data URL. */
  typeIcon: (extension: string) => ipcRenderer.invoke('icon:type', extension),
  /** Opens the menu holding the actions the footer has no room for. */
  showMoreMenu: () => ipcRenderer.invoke('menu:more'),
  quit: () => ipcRenderer.invoke('app:quit'),

  /** Whether the app opens at login, or null in a build that cannot. */
  loginItemStatus: () => ipcRenderer.invoke('loginItem:status'),
  /** Turns opening at login on or off, and answers with the status the system reports after. */
  setLoginItem: (on: boolean) => ipcRenderer.invoke('loginItem:set', on),

  /** Where the app is with its own updates: idle, checking, downloading or ready. */
  updateState: () => ipcRenderer.invoke('update:state'),
  /** Quits, installs the staged update and relaunches. Does nothing until one is ready. */
  installUpdate: () => ipcRenderer.invoke('update:install'),
  /** Fires with the new state each time it changes. */
  onUpdate: (listener: (state: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload)
    ipcRenderer.on('update', handler)
    return () => ipcRenderer.removeListener('update', handler)
  },

  /** Fires when the library, the connection or sync state changes. */
  onChange: (listener: (event: ChangeEvent) => void) => {
    const handler = (_event: unknown, payload: ChangeEvent) => listener(payload)
    ipcRenderer.on('change', handler)
    return () => ipcRenderer.removeListener('change', handler)
  },

  /** Fires with each cache change the daemon made, for this window to apply. */
  onCache: (listener: (message: CacheMessage) => void) => {
    const handler = (_event: unknown, payload: CacheMessage) => listener(payload)
    ipcRenderer.on('cache', handler)
    return () => ipcRenderer.removeListener('cache', handler)
  },
  platform: process.platform,
}

contextBridge.exposeInMainWorld('sia', api)

export type SiaApi = typeof api
