/**
 * The long run of the missed-changes pass's random check (`randomPass.ts`):
 * `bun run test:random <count> <from> [crash | orders | provider] [counter]`.
 * With no mode it checks that the library matches the folder after each
 * start, `crash` stops each pass part way and starts again after more
 * changes, and `orders` has another device's changes arrive at each point of
 * the pass. `provider` runs the provider itself instead (`randomProvider.ts`).
 * `counter` gives the library's rows counter ids rather than the app's
 * random ones. Prints how many seeds failed and, for each kind of failure,
 * the first seeds that show it.
 */
import { check, checkOrders, useCounterIds } from './randomPass'
import { checkProvider } from './randomProvider'

const [count, from] = [Number(process.argv[2] ?? 20_000), Number(process.argv[3] ?? 1)]
const crash = process.argv.includes('crash')
const orders = process.argv.includes('orders')
const provider = process.argv.includes('provider')
const counter = process.argv.includes('counter')
if (counter) useCounterIds()
const kinds = new Map<string, number[]>()
const started = performance.now()
for (let seed = from; seed < from + count; seed++) {
  const { fails } = provider
    ? await checkProvider(seed)
    : orders
      ? await checkOrders(seed)
      : await check(seed, { crash })
  if (fails.length === 0) continue
  const kind = fails.join(' + ')
  kinds.set(kind, [...(kinds.get(kind) ?? []), seed])
}
const failed = [...kinds.values()].flat().length
console.log(
  JSON.stringify({
    count,
    from,
    mode: provider ? 'provider' : orders ? 'orders' : crash ? 'crash' : 'plain',
    ids: counter ? 'counter' : 'random',
    failed,
    seconds: Math.round((performance.now() - started) / 1000),
  }),
)
for (const [kind, seeds] of kinds)
  console.log(`${seeds.length}\t${kind}\t${seeds.slice(0, 10).join(' ')}`)
