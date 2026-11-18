import { sleepUntil } from './clock.ts'
import { humanClient, labBuyer } from './lab-buyers.ts'
import { capacityWindow, constantArrivals } from './schedule.ts'
import { owns, runShard } from './shard.ts'

await runShard('usage: capacity.ts <origin>[,<origin>...] <drop id> <per second> <shard>/<shards> <session key>', ({ dropId, size, shard, startsAt, sign }) => {
  const arrivals = constantArrivals(size, capacityWindow.warmUpMs + capacityWindow.measuredMs)
  const crowd = arrivals.length
  const purchases = arrivals.flatMap((offset, buyer) => (owns(shard, buyer) ? [{ buyer, token: sign(labBuyer(buyer)), at: startsAt + offset }] : []))
  return {
    firstArrival: startsAt,
    send: (recorder) =>
      Promise.all(
        purchases.map(async ({ buyer, token, at }) => {
          const key = `buyer-${String(buyer)}-key-1`
          await sleepUntil(at)
          await recorder.send(
            { buyer, client: humanClient(buyer, crowd) },
            'purchase',
            key,
            { method: 'POST', path: `/drops/${String(dropId)}/purchase`, headers: { authorization: `Bearer ${token}`, 'idempotency-key': key } },
            at,
          )
        }),
      ),
  }
})
