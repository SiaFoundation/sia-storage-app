/*
 * The app's native message boxes.
 *
 * Windows puts a title bar on a message box, and Electron fills it with the
 * app's name from `package.json` when given no title. The packaged app's
 * name there is its bundle id, such as `sia.storage.desktop.beta`, because
 * the app's data folders are named from it, so each box is titled with the
 * name people know the app by. On Windows, Electron also draws every button
 * other than OK, Cancel, Yes, No, Retry and Close as a command link, a large
 * arrow and label, which `noLink` turns into the plain buttons macOS shows.
 * macOS draws no title.
 */

import { dialog, type MessageBoxOptions, type MessageBoxReturnValue } from 'electron'

export function showMessageBox(
  appName: string,
  options: MessageBoxOptions,
): Promise<MessageBoxReturnValue> {
  return dialog.showMessageBox({ title: appName, noLink: true, ...options })
}
