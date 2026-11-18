import { actAsHuman } from './human.ts'
import { humanClient, labBuyer } from './lab-buyers.ts'
import { seededRandom } from './random.ts'
import { burstArrivals } from './schedule.ts'
import { owns, runShard } from './shard.ts'
import { phoneSolveTimes } from './solve-times.ts'

await runShard(
  'usage: drop.ts <origin>[,<origin>...] <drop id> <burst> <shard>/<shards> <session key>',
  ({ dropId, size, shard, startsAt, endsAt, room, sign }) => {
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
    return { firstArrival: startsAt + (arrivals[0] ?? 0), send: (recorder) => Promise.all(humans.map((human) => actAsHuman(human, recorder))) }
  },
)
