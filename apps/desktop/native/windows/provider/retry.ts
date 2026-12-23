/**
 * How long the provider waits before its next pass after one failed. A pass
 * that failed after the daemon answered, as where it refuses what was done in
 * the folder while the app was closed, lists the library and walks the
 * folder on each try, so those back off, doubling up to a minute. A pass that
 * could not reach the daemon at all, as while the app restarts it, tries again
 * after `base`, so the folder links up within a second of the daemon's return.
 */
export const RETRY_MAX_MS = 60_000

export function nextRetryMs(current: number, base: number, reached: boolean): number {
  return reached ? Math.min(current * 2, RETRY_MAX_MS) : base
}
