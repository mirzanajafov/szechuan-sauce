import { fleetLoad, fleetOf } from './bots.ts'
import { actAsHuman } from './human.ts'
import { humanClient, labBuyer } from './lab-buyers.ts'
import { seededRandom } from './random.ts'
import { burstArrivals } from './schedule.ts'
import { owns, runShard } from './shard.ts'
import { phoneSolveTimes } from './solve-times.ts'

const usage = 'usage: drop.ts <origin>[,<origin>...] <drop id> <burst> <shard>/<shards> <session key> [<fleet addresses>[:signup]]'

await runShard(usage, ({ dropId, size, shard, startsAt, endsAt, room, sign, options }) => {
  const [fleetArgument, ...rest] = options
  if (rest.length > 0) throw new Error(usage)
  const fleet = fleetOf(fleetArgument, usage)
  const arrivals = burstArrivals(size, seededRandom(size))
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
  const bots = fleet && fleetLoad(fleet, { dropId, startsAt, endsAt, room, owns: (slot) => owns(shard, slot), sign })
  return {
    firstArrival: Math.min(startsAt + (arrivals[0] ?? 0), bots?.firstArrival ?? Infinity),
    send: (recorder) => Promise.all([...humans.map((human) => actAsHuman(human, recorder)), bots?.send(recorder)]),
    ...(bots && { signedUp: bots.signedUp }),
  }
})
