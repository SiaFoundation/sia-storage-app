/**
 * The file manager folder over one launch of the app. It shows only while
 * this machine has an account: a launch with no account removes any folder an
 * earlier launch left, and a sign-in adds it, at most once per launch. Signing
 * out removes the folder with the old account's files in it and relaunches,
 * and a folder put back then would be empty, with no account behind it.
 *
 * A removal that fails does not throw. Both platforms leave the `error` state
 * and the folder still registered, holding the signed-out account's file
 * names and downloaded contents, and registering the same folder for whoever
 * signs in next would show them those. So a sign-in after a failed removal
 * runs the removal again, and adds the folder only once it has gone. While it
 * stays, the folder is left off, the daemon's return does not register it
 * either, and the next sign-in or daemon connect tries again.
 */

import { log } from './log'
import type { PlatformIntegration, ShellConfig } from './platform/types'

export type SignedInFolder = ReturnType<typeof createSignedInFolder>

export function createSignedInFolder(opts: {
  platform: Pick<PlatformIntegration, 'start' | 'stop' | 'status'>
  shell: ShellConfig
  quitting: () => boolean
  /**
   * The daemon's answer on whether this machine has an account. Waits while
   * the daemon is not answering, since a daemon busy right after a sign-in
   * does not mean no account, and resolves null only when the wait is ended.
   */
  accountState: () => Promise<boolean | null>
  /** Runs once the folder has been registered. */
  onStarted: () => Promise<void>
}) {
  const { platform, shell, quitting } = opts
  let removal: Promise<void> | null = null
  /** True once a register was attempted, false when a removal left the folder in place. */
  let starting: Promise<boolean> | null = null

  const removed = () => platform.status() === 'absent' || platform.status() === 'unsupported'

  function remove(): Promise<void> {
    removal = platform
      .stop({ remove: true, config: shell })
      .then(() => log.info('mount', 'cleared', { state: platform.status() }))
      .catch((e) => log.error('mount', 'clear_failed', { error: e as Error }))
    return removal
  }

  /** For a launch the daemon says has no account. */
  function clear(): void {
    // The launch's answer can arrive after a sign-in has started the folder.
    if (quitting() || starting || removal) return
    void remove()
  }

  function start(): Promise<boolean> {
    if (quitting()) return Promise.resolve(false)
    starting ??= (async () => {
      try {
        // A sign-in during the removal waits for it before adding the folder.
        if (removal) {
          await removal
          if (!removed() && !quitting()) await remove()
          if (!removed()) {
            log.error('mount', 'start_blocked', { state: platform.status() })
            starting = null
            return false
          }
        }
        if (quitting()) return false
        await platform.start(shell)
        log.info('mount', 'state', { state: platform.status() })
        await opts.onStarted()
      } catch (e) {
        // A missing shell is not fatal: the tray and the window still work, and
        // the status surface reads the mount state itself through `shellStatus`.
        log.error('mount', 'unavailable', { error: e as Error })
      }
      return true
    })()
    return starting
  }

  return {
    clear,
    start,
    /** For a sign-in or a daemon connect, which may come before the daemon can answer. */
    startIfSignedIn(): void {
      if (starting) return
      void opts.accountState().then((has) => {
        if (has === true) void start()
      })
    },
    /** Whether a register was attempted this launch, once it has finished. */
    registered: (): Promise<boolean> => starting ?? Promise.resolve(false),
    /** The removal in progress or last run, for a quit to wait on. */
    removal: (): Promise<void> | null => removal,
  }
}
