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
  /** The app that shows the synced folder. */
  fileManager: string
  /** Where the app's icon lives while no window is open. */
  iconArea: string
  /**
   * Where to look when the icon is not in sight. Windows 11 keeps a new app's
   * notification area icon behind the ^ arrow until the user pins it.
   */
  iconHint?: string
  /**
   * The line under "folder not connected" when adding the folder failed. On
   * macOS that is the system refusing to register the domain. On Windows it is
   * the app's own provider exiting, or failing to take the folder down at
   * sign-out. The provider exits with code 1 whether Windows refused to
   * register the sync root or the provider itself failed, so the app cannot
   * tell a refusal by Windows from its own failure, and the copy does not
   * blame Windows.
   */
  folderFailed: string
  /** What the status tooltip says about that failure, and what to do. */
  folderFailedHelp: string
  /** The setup view's button to the system's setting that keeps the icon in sight, where it has one. */
  iconSettings?: string
  /** What the Open at login switch says when the system refused to add the app. */
  loginItemRefused: string
  /** What the switch says of a login item the user turned off in the system's settings. */
  loginItemTurnedOff: string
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
   * Which file manager the app draws for this platform: its window with the
   * folder in it, in the tour and the setup view, and its folder and file
   * icons in the app's lists. Null where the app has no drawing of the file
   * manager, where those views show photos and the lists Finder's icons.
   */
  folderArt: 'finder' | 'explorer' | null
}

const DARWIN: PlatformTerms = {
  computer: 'Mac',
  fileManager: 'Finder',
  iconArea: 'menu bar',
  folderFailed: 'macOS could not add the folder',
  folderFailedHelp:
    'The Sia Storage folder is not in Finder. Quit and reopen the app to add it again.',
  loginItemRefused: 'macOS did not add the app to Login Items.',
  loginItemTurnedOff: 'Turned off in System Settings, under General > Login Items.',
  removeDownload: 'Remove Download',
  folderList: 'sidebar',
  preparing: 'macOS is listing your folders, so that they open without a wait.',
  foldersLater: 'Folders load as you open them',
  hasFolder: true,
  folderArt: 'finder',
}
const WIN32: PlatformTerms = {
  computer: 'PC',
  fileManager: 'File Explorer',
  iconArea: 'notification area',
  folderFailed: 'Sia Storage could not connect the folder',
  folderFailedHelp:
    'Sia Storage could not connect its folder in File Explorer. Open Logs from the More menu for the reason, or quit and reopen the app.',
  iconHint:
    'If the icon is not in sight, select the ^ arrow near the clock, or turn it on in taskbar settings.',
  iconSettings: 'Open taskbar settings',
  loginItemRefused: 'Windows did not add the app to its startup apps.',
  loginItemTurnedOff: 'Turned off in Settings, under Apps > Startup.',
  removeDownload: 'Free up space',
  folderList: 'navigation pane',
  preparing:
    'Sia Storage is adding your folders to File Explorer, so that they open without a wait.',
  foldersLater: 'Folders appear as they are added',
  hasFolder: true,
  folderArt: 'explorer',
}
const OTHER: PlatformTerms = {
  computer: 'computer',
  fileManager: 'file manager',
  iconArea: 'system tray',
  folderFailed: 'Sia Storage could not connect the folder',
  folderFailedHelp:
    'Sia Storage could not connect its folder. Open Logs from the More menu for the reason, or quit and reopen the app.',
  loginItemRefused: 'The system did not add the app to its startup apps.',
  loginItemTurnedOff: "Turned off in the system's settings.",
  removeDownload: 'free up space',
  folderList: 'sidebar',
  preparing: 'Your folders are being listed, so that they open without a wait.',
  foldersLater: 'Folders load as you open them',
  hasFolder: false,
  folderArt: null,
}

export function platformTerms(platform: string): PlatformTerms {
  if (platform === 'darwin') return DARWIN
  if (platform === 'win32') return WIN32
  return OTHER
}
