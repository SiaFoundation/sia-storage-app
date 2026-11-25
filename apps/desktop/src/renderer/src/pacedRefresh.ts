/*
 * Reruns a read after library changes at a rate set by what the read costs.
 *
 * The daemon answers every call on one thread, and its health check waits
 * behind whatever read is running. A count that takes 100 ms, rerun once a
 * second while a sync or an upload changes the library, takes a tenth of that
 * thread. Here a read starts no sooner than `minGapMs` after the last one
 * started, and no sooner than its last run time divided by `share`, so its
 * reruns use at most that share of the daemon's time however slow it gets.
 * A change that arrives while the read is waiting or running is not lost: the
 * read runs once more when its turn comes.
 */

export type PacedRefresh = {
  /** Says the library changed. */
  trigger(): void
  /** Drops any rerun still waiting. */
  stop(): void
}

export function pacedRefresh(
  run: () => Promise<unknown>,
  opts: { minGapMs: number; share: number },
): PacedRefresh {
  let running = false
  let changedWhileRunning = false
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastStart = Number.NEGATIVE_INFINITY
  let lastCost = 0

  async function start() {
    timer = null
    if (stopped) return
    running = true
    changedWhileRunning = false
    lastStart = performance.now()
    try {
      await run()
    } catch {
      // A failed read keeps its last answer on screen, and the next change
      // tries again.
    } finally {
      lastCost = performance.now() - lastStart
      running = false
    }
    if (changedWhileRunning) schedule()
  }

  function schedule() {
    if (stopped) return
    if (running) {
      changedWhileRunning = true
      return
    }
    if (timer) return
    const gap = Math.max(opts.minGapMs, lastCost / opts.share)
    const wait = lastStart + gap - performance.now()
    if (wait <= 0) void start()
    else timer = setTimeout(() => void start(), wait)
  }

  return {
    trigger: schedule,
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}
