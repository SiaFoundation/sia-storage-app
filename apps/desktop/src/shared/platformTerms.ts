/*
 * The words the app's copy uses for things each OS names differently: the
 * computer, its file manager, and where the app's icon sits. Copy is written
 * with these rather than "Mac" and "Finder", so one sentence reads right on
 * every platform.
 *
 * Shared by the main process, which knows the platform from Node, and the
 * windows, which get it from the preload bridge.
 */

export type PlatformTerms = {
  /** What a person calls this computer, after "this": Mac, PC. */
  computer: string
  /** The operating system, where copy says what it did or refused. */
  system: string
  /** The app that shows the synced folder. */
  fileManager: string
  /** Where the app's icon lives while no window is open. */
  iconArea: string
  /** The file manager's command that drops a file's downloaded copy. */
  removeDownload: string
  /** The part of the file manager's window that lists the folder by name. */
  folderList: string
  /**
   * What is happening while the folder's contents are first listed. macOS
   * asks the app for each folder, and on Windows the app fills the folder in.
   */
  preparing: string
  /** What the setup view says of the folders when that first listing has not begun in time. */
  foldersLater: string
  /**
   * Whether copy points people at the app's folder in the file manager, which
   * the tour says takes files added to it and uploads them. Left out where the
   * folder does not send what is done in it to the library.
   */
  hasFolder: boolean
  /**
   * Whether the app has a drawing of this platform's file manager with the
   * folder in it. The only one drawn is Finder's window, and the tour and the
   * setup view show photos in its place elsewhere.
   */
  folderArt: boolean
}

const DARWIN: PlatformTerms = {
  computer: 'Mac',
  system: 'macOS',
  fileManager: 'Finder',
  iconArea: 'menu bar',
  removeDownload: 'Remove Download',
  folderList: 'sidebar',
  preparing: 'macOS is listing your folders, so that they open without a wait.',
  foldersLater: 'Folders load as you open them',
  hasFolder: true,
  folderArt: true,
}
const WIN32: PlatformTerms = {
  computer: 'PC',
  system: 'Windows',
  fileManager: 'File Explorer',
  iconArea: 'taskbar',
  removeDownload: 'Free up space',
  folderList: 'navigation pane',
  preparing:
    'Sia Storage is adding your folders to File Explorer, so that they open without a wait.',
  foldersLater: 'Folders appear as they are added',
  hasFolder: false,
  folderArt: false,
}
const OTHER: PlatformTerms = {
  computer: 'computer',
  system: 'the system',
  fileManager: 'file manager',
  iconArea: 'system tray',
  removeDownload: 'free up space',
  folderList: 'sidebar',
  preparing: 'Your folders are being listed, so that they open without a wait.',
  foldersLater: 'Folders load as you open them',
  hasFolder: false,
  folderArt: false,
}

export function platformTerms(platform: string): PlatformTerms {
  if (platform === 'darwin') return DARWIN
  if (platform === 'win32') return WIN32
  return OTHER
}
