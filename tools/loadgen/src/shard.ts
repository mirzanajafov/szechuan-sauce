import { positive, type Shard, shardOf } from './arguments.ts'
import { now, sleepUntil } from './clock.ts'
import { fields } from './json.ts'
import { type LabBuyer, labTokens } from './lab-buyers.ts'
import { connectionsPerInstance, ProxyLayer } from './proxy.ts'
import { Recorder } from './records.ts'
import { constantArrivals } from './schedule.ts'

const warmUpRate = 250
const warmUpMs = 2000
const warmUpLeadMs = 4000
const poolRoundMs = 1000

export function owns(shard: Shard, buyer: number): boolean {
  return buyer % shard.of === shard.index
}

function shardProxy(origins: string, shard: Shard): { proxy: ProxyLayer; inFlight: number } {
  const instances = origins.split(',')
  const connections = Math.floor(connectionsPerInstance / shard.of)
  return { proxy: new ProxyLayer(instances, connections), inFlight: connections * instances.length }
}

function readDrop(recorder: Recorder, dropId: number, at: number) {
  return recorder.send(-1, 'probe', null, { method: 'GET', path: `/drops/${String(dropId)}`, headers: {} }, at)
}

async function startOf(proxy: ProxyLayer, dropId: number): Promise<number> {
  const record = await readDrop(new Recorder(proxy), dropId, now())
  const startsAt = fields(record.answer)?.startsAt
  const at = typeof startsAt === 'string' ? Date.parse(startsAt) : Number.NaN
  if (record.status !== 200 || !Number.isFinite(at)) throw new Error(`drop ${String(dropId)} could not be read: ${JSON.stringify(record.answer)}`)
  return at
}

async function warmUp(proxy: ProxyLayer, inFlight: number, dropId: number, firstArrival: number): Promise<void> {
  const recorder = new Recorder(proxy)
  const startsAt = firstArrival - warmUpLeadMs
  const reads = constantArrivals(warmUpRate, warmUpMs).filter((offset) => startsAt + offset >= now())
  await Promise.all(
    reads.map(async (offset) => {
      await sleepUntil(startsAt + offset)
      await readDrop(recorder, dropId, startsAt + offset)
    }),
  )
  if (now() < firstArrival - poolRoundMs) await Promise.all(Array.from({ length: inFlight }, () => readDrop(recorder, dropId, now())))
}

export interface ShardContext {
  dropId: number
  size: number
  shard: Shard
  startsAt: number
  sign: (buyer: LabBuyer) => string
}

export interface ShardLoad {
  firstArrival: number
  send: (recorder: Recorder) => Promise<unknown>
}

export async function runShard(usage: string, plan: (context: ShardContext) => ShardLoad): Promise<void> {
  const [origins, drop, size, shardArg, sessionKey] = process.argv.slice(2)
  if (!origins || !sessionKey) throw new Error(usage)
  const dropId = positive(drop, usage)
  const shard = shardOf(shardArg, usage)
  const { proxy, inFlight } = shardProxy(origins, shard)
  const startsAt = await startOf(proxy, dropId)
  const { firstArrival, send } = plan({ dropId, size: positive(size, usage), shard, startsAt, sign: labTokens(sessionKey) })
  await warmUp(proxy, inFlight, dropId, firstArrival)
  const recorder = new Recorder(proxy)
  await send(recorder)
  await proxy.close()
  process.stdout.write(JSON.stringify(recorder.records))
}
