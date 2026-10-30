import { actAsHuman } from './human.ts'
import { labBuyer, labTokens } from './lab-buyers.ts'
import { seededRandom } from './random.ts'
import { Recorder } from './records.ts'
import { burstArrivals } from './schedule.ts'
import { positive, shardOf } from './arguments.ts'
import { owns, shardProxy, startOf, warmUp } from './shard.ts'

const usage = 'usage: drop.ts <origin>[,<origin>...] <drop id> <burst> <shard>/<shards> <session key>'
const [origins, drop, burst, shardArg, sessionKey] = process.argv.slice(2)
if (!origins || !sessionKey) throw new Error(usage)
const dropId = positive(drop, usage)
const buyers = positive(burst, usage)
const shard = shardOf(shardArg, usage)

const { proxy, inFlight } = shardProxy(origins, shard)
const startsAt = await startOf(proxy, dropId)
const arrivals = burstArrivals(buyers, seededRandom(buyers))
const sign = labTokens(sessionKey)
const humans = arrivals.flatMap((offset, buyer) =>
  owns(shard, buyer)
    ? [{ buyer, token: sign(labBuyer(buyer)), dropId, arrivesAt: startsAt + offset, random: seededRandom(Math.imul(buyers, 0x9e3779b1) + buyer) }]
    : [],
)
await warmUp(proxy, inFlight, dropId, Math.min(...humans.map((human) => human.arrivesAt)))
const recorder = new Recorder(proxy)
await Promise.all(humans.map((human) => actAsHuman(human, recorder)))
await proxy.close()
process.stdout.write(JSON.stringify(recorder.records))
