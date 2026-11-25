/*
 * Where a library file sits inside the Finder folder, and what to show for
 * it there. Names and folders arrive from synced metadata another device
 * wrote, so one that would step outside the folder is refused rather than
 * joined.
 */

import type { Stats } from 'node:fs'
import { stat } from 'node:fs/promises'
import * as nodePath from 'node:path'

/**
 * The file's path inside the mount, or null when the folder or the name
 * would leave it. A `..` segment, an empty one, or a separator inside a name
 * all count, because each makes the joined path name something other than
 * the item the file manager lists. A `/` is a separator on Windows too, where
 * the name would otherwise lead to another file, which a reveal then opens.
 * `path` is the platform's, and a test passes Windows'.
 */
export function finderPath(
  mount: string,
  folder: string | null,
  name: string,
  path: typeof nodePath.posix = nodePath,
): string | null {
  const { isAbsolute, join, relative, sep } = path
  const segments = [...(folder ? folder.split('/') : []), name]
  const step = (s: string) =>
    s === '' || s === '.' || s === '..' || s.includes('/') || s.includes(sep)
  if (segments.some(step)) return null
  const joined = join(mount, ...segments)
  const inside = relative(mount, joined)
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return null
  }
  return joined
}

/**
 * How long the file's path gets to answer a stat. A folder Finder has never
 * listed is enumerated by the File Provider extension on first lookup, which
 * waits on the daemon.
 */
const LOOKUP_TIMEOUT_MS = 3_000

/** The path's stat, or null where it is missing or does not answer in time. */
async function lookup(path: string): Promise<Stats | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), LOOKUP_TIMEOUT_MS)
  })
  try {
    return await Promise.race([stat(path), timeout])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Where to point the file manager for the file at `path` in `mount`: the
 * file itself, else the folder holding it, else the mount. The folder is
 * opened only where it is one. A file can be at its path, as one whose name
 * differs from the folder's only in case where the system ignores case, and
 * opening that would open, or run, another file.
 */
export async function revealTarget(
  mount: string,
  path: string,
): Promise<{ show: string } | { open: string }> {
  if (await lookup(path)) return { show: path }
  const parent = nodePath.dirname(path)
  const folder = parent !== mount && (await lookup(parent))?.isDirectory()
  return { open: folder ? parent : mount }
}
