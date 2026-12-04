/*
 * Shows a library file selected in its Finder window, from the popover's
 * activity list.
 *
 * The renderer names the file by id and nothing else, and the name and folder
 * are read from the daemon here, so a page cannot point Finder at a path of
 * its choosing. Names arrive from synced metadata another device wrote, which
 * is why a name or folder that would step outside the mount is refused rather
 * than joined.
 */

import { shell } from 'electron'
import { finderPath, revealTarget } from './finderPath'
import { log } from './log'
import { call } from './rpc'

/**
 * Selects the file in Finder. When the system has not written the file out
 * yet, which it does lazily per folder, the folder holding it opens instead,
 * and the mount itself when that is missing or is not a folder.
 */
export async function revealFile(mount: string, fileId: string): Promise<void> {
  const [file, folder] = (await Promise.all([
    call('ds:files:getById', [fileId]),
    call('ds:directories:getPathForFile', [fileId]),
  ])) as [{ name?: unknown } | null, unknown]
  if (!file || typeof file.name !== 'string') return
  const folderPath = typeof folder === 'string' && folder !== '' ? folder : null

  const path = finderPath(mount, folderPath, file.name)
  if (!path) {
    log.error('shell', 'reveal_refused', { fileId })
    return
  }
  const target = await revealTarget(mount, path)
  if ('show' in target) return void shell.showItemInFolder(target.show)
  const reason = await shell.openPath(target.open)
  if (reason) log.error('shell', 'open_failed', { path: target.open, reason })
}
