import { dropOptions } from './arguments.ts'
import { fleetLoad } from './bots.ts'
import { actAsHuman } from './human.ts'
import { humanClient, labBuyer } from './lab-buyers.ts'
import { seededRandom } from './random.ts'
import { burstArrivals, withEarlyArrivals } from './schedule.ts'
import { owns, runShard } from './shard.ts'
import { phoneSolveTimes, scriptSolveTimes } from './solve-times.ts'

const usage =
  "usage: drop.ts <origin>[,<origin>...] <drop id> <burst> <shard>/<shards> <session key> [--fleet <addresses>[:signup] [--swarm-lead-ms <ms under the hammer's 2000, so the swarm never buys before its sign-ups>, without a room only]] [--early-share <share>, with a room only and then required]"

await runShard(usage, ({ dropId, size, shard, opensAt, startsAt, endsAt, room, sign, options }) => {
  const { fleet, earlyShare } = dropOptions(options, room, usage)
  const arrivals = withEarlyArrivals(burstArrivals(size, seededRandom(size)), earlyShare, startsAt - opensAt)
  const humans = arrivals.flatMap((offset, buyer) =>
    owns(shard, buyer)
      ? [
          {
            buyer,
            client: humanClient(buyer, arrivals.length),
            token: sign(labBuyer(buyer)),
            dropId,
            arrivesAt: startsAt + offset,
            endsAt,
            random: seededRandom(Math.imul(size, 0x9e3779b1) + buyer),
            ...(room && { room: phoneSolveTimes }),
          },
        ]
      : [],
  )
  const bots =
    fleet && fleetLoad(fleet, { dropId, opensAt, startsAt, endsAt, ...(room && { room: scriptSolveTimes }), owns: (slot) => owns(shard, slot), sign })
  return {
    firstArrival: Math.min(startsAt + Math.min(...arrivals), bots?.firstArrival ?? Infinity),
    send: (recorder) => Promise.all([...humans.map((human) => actAsHuman(human, recorder)), bots?.send(recorder)]),
    ...(bots && { signedUp: bots.signedUp }),
  }
})
