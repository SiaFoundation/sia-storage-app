import { describe, expect, it, mock } from 'bun:test'
import type { ShellState, StopOptions } from './platform/types'

mock.module('./log', () => ({ log: { info: () => {}, error: () => {} } }))

const { createSignedInFolder } = await import('./signedInFolder')

const shell = { runtime: 'bun', domainId: 'sia', displayName: 'Sia Storage' }

/**
 * A platform whose removals fail the first `failures` times, as one whose
 * folder a program holds open, reporting `error` with the folder still there.
 */
function fakePlatform(failures: number) {
  let state: ShellState = 'absent'
  const calls: string[] = []
  let left = failures
  return {
    calls,
    platform: {
      async start() {
        calls.push('start')
        state = 'mounted'
      },
      async stop(opts?: StopOptions) {
        calls.push(opts?.remove ? 'remove' : 'stop')
        if (left > 0) {
          left -= 1
          state = 'error'
          return
        }
        state = 'absent'
      },
      status: () => state,
    },
  }
}

function folderOver(
  failures: number,
  accountState: () => Promise<boolean | null> = async () => true,
) {
  const fake = fakePlatform(failures)
  const folder = createSignedInFolder({
    platform: fake.platform,
    shell,
    quitting: () => false,
    accountState,
    onStarted: async () => {},
  })
  return { ...fake, folder }
}

describe('the file manager folder over a launch', () => {
  it('a sign-in after a removal that failed removes the folder again before adding it', async () => {
    const { calls, folder } = folderOver(1)
    folder.clear()
    expect(await folder.start()).toBe(true)
    expect(calls).toEqual(['remove', 'remove', 'start'])
    expect(await folder.registered()).toBe(true)
  })

  it('leaves the folder off while the old one cannot be removed, and the daemon coming back does not add it', async () => {
    const { calls, folder } = folderOver(2)
    folder.clear()
    expect(await folder.start()).toBe(false)
    expect(calls).toEqual(['remove', 'remove'])
    expect(await folder.registered()).toBe(false)
  })

  it('tries the removal again at the next sign-in, and adds the folder once it goes', async () => {
    const { calls, folder } = folderOver(2)
    folder.clear()
    await folder.start()
    expect(await folder.start()).toBe(true)
    expect(calls).toEqual(['remove', 'remove', 'remove', 'start'])
  })

  it('adds the folder without a removal at a launch that has an account', async () => {
    const { calls, folder } = folderOver(0)
    await folder.start()
    expect(calls).toEqual(['start'])
  })

  it('adds the folder after a sign-in once a daemon that was not answering says there is an account', async () => {
    let answer: (has: boolean | null) => void = () => {}
    const { calls, folder } = folderOver(0, () => new Promise((resolve) => (answer = resolve)))
    folder.startIfSignedIn()
    await Bun.sleep(0)
    expect(calls).toEqual([])
    answer(true)
    await Bun.sleep(0)
    expect(calls).toEqual(['start'])
  })

  it('adds no folder when the daemon says there is no account', async () => {
    const { calls, folder } = folderOver(0, async () => false)
    folder.startIfSignedIn()
    await Bun.sleep(0)
    expect(calls).toEqual([])
  })
})
