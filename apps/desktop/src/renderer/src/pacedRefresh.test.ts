import { describe, expect, it } from 'bun:test'
import { pacedRefresh } from './pacedRefresh'

function counter(costMs = 0) {
  const starts: number[] = []
  const run = async () => {
    starts.push(performance.now())
    if (costMs > 0) await Bun.sleep(costMs)
  }
  return { starts, run }
}

describe('rerunning a read after library changes', () => {
  it('runs the first change at once and a burst inside the gap once more after it', async () => {
    const { starts, run } = counter()
    const paced = pacedRefresh(run, { minGapMs: 50, share: 1 })

    for (let i = 0; i < 10; i++) paced.trigger()
    expect(starts).toHaveLength(1)

    await Bun.sleep(80)
    expect(starts).toHaveLength(2)
    paced.stop()
  })

  it('waits its last run time divided by its share before running again', async () => {
    const { starts, run } = counter(30)
    const paced = pacedRefresh(run, { minGapMs: 1, share: 0.2 })

    paced.trigger()
    await Bun.sleep(40)
    paced.trigger()
    await Bun.sleep(60)
    expect(starts).toHaveLength(1)

    await Bun.sleep(150)
    expect(starts).toHaveLength(2)
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(150)
    paced.stop()
  })

  it('runs once more after a run that a change arrived during', async () => {
    const { starts, run } = counter(30)
    const paced = pacedRefresh(run, { minGapMs: 1, share: 1 })

    paced.trigger()
    paced.trigger()
    paced.trigger()
    expect(starts).toHaveLength(1)

    await Bun.sleep(120)
    expect(starts).toHaveLength(2)
    paced.stop()
  })

  it('drops a rerun still waiting once stopped', async () => {
    const { starts, run } = counter()
    const paced = pacedRefresh(run, { minGapMs: 30, share: 1 })

    paced.trigger()
    paced.trigger()
    paced.stop()
    await Bun.sleep(60)
    expect(starts).toHaveLength(1)
  })
})
