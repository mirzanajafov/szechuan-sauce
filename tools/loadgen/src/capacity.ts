import { sleepUntil } from './clock.ts'
import { labBuyer, labTokens } from './lab-buyers.ts'
import { Recorder } from './records.ts'
import { capacityWindow, constantArrivals } from './schedule.ts'
import { positive, shardOf } from './arguments.ts'
import { owns, shardProxy, startOf, warmUp } from './shard.ts'

const usage = 'usage: capacity.ts <origin>[,<origin>...] <drop id> <per second> <shard>/<shards> <session key>'
const [origins, drop, rate, shardArg, sessionKey] = process.argv.slice(2)
if (!origins || !sessionKey) throw new Error(usage)
const dropId = positive(drop, usage)
const perSecond = positive(rate, usage)
const shard = shardOf(shardArg, usage)

const { proxy, inFlight } = shardProxy(origins, shard)
const startsAt = await startOf(proxy, dropId)
const sign = labTokens(sessionKey)
const purchases = constantArrivals(perSecond, capacityWindow.warmUpMs + capacityWindow.measuredMs).flatMap((offset, buyer) =>
  owns(shard, buyer) ? [{ buyer, token: sign(labBuyer(buyer)), at: startsAt + offset }] : [],
)
await warmUp(proxy, inFlight, dropId, startsAt)
const recorder = new Recorder(proxy)
await Promise.all(
  purchases.map(async ({ buyer, token, at }) => {
    const key = `buyer-${String(buyer)}-key-1`
    await sleepUntil(at)
    await recorder.send(
      buyer,
      'purchase',
      key,
      { method: 'POST', path: `/drops/${String(dropId)}/purchase`, headers: { authorization: `Bearer ${token}`, 'idempotency-key': key } },
      at,
    )
  }),
)
await proxy.close()
process.stdout.write(JSON.stringify(recorder.records))
