import { positive, type Shard, shardOf } from './arguments.ts'
import { now, sleepUntil } from './clock.ts'
import { fields } from './json.ts'
import { type LabBuyer, labTokens } from './lab-buyers.ts'
import { connectionsPerInstance, connectionsPerShard, ProxyLayer } from './proxy.ts'
import { Recorder } from './records.ts'
import { constantArrivals } from './schedule.ts'

const warmUpRate = 250
const warmUpMs = 2000
const warmUpLeadMs = 4000
const poolRoundMs = 1000

export function owns(shard: Shard, buyer: number): boolean {
  return buyer % shard.of === shard.index
}

function shardProxy(origins: string, shard: Shard): ProxyLayer {
  return new ProxyLayer(origins.split(','), connectionsPerShard(connectionsPerInstance, shard.of))
}

function readDrop(recorder: Recorder, dropId: number, at: number) {
  return recorder.send(-1, 'probe', null, { method: 'GET', path: `/drops/${String(dropId)}`, headers: {} }, at)
}

function timeOf(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN
}

async function scheduleOf(proxy: ProxyLayer, dropId: number): Promise<{ startsAt: number; endsAt: number }> {
  const record = await readDrop(new Recorder(proxy), dropId, now())
  const drop = fields(record.answer)
  const startsAt = timeOf(drop?.startsAt)
  const endsAt = timeOf(drop?.endsAt)
  if (record.status !== 200 || !Number.isFinite(startsAt) || !Number.isFinite(endsAt)) {
    throw new Error(`drop ${String(dropId)} could not be read: ${JSON.stringify(record.answer)}`)
  }
  return { startsAt, endsAt }
}

async function warmUp(proxy: ProxyLayer, dropId: number, firstArrival: number): Promise<void> {
  const recorder = new Recorder(proxy)
  const startsAt = firstArrival - warmUpLeadMs
  const reads = constantArrivals(warmUpRate, warmUpMs).filter((offset) => startsAt + offset >= now())
  await Promise.all(
    reads.map(async (offset) => {
      await sleepUntil(startsAt + offset)
      await readDrop(recorder, dropId, startsAt + offset)
    }),
  )
  if (now() < firstArrival - poolRoundMs) await Promise.all(Array.from({ length: proxy.connectionCount }, () => readDrop(recorder, dropId, now())))
}

export interface ShardContext {
  dropId: number
  size: number
  shard: Shard
  startsAt: number
  endsAt: number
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
  const proxy = shardProxy(origins, shard)
  const { startsAt, endsAt } = await scheduleOf(proxy, dropId)
  const { firstArrival, send } = plan({ dropId, size: positive(size, usage), shard, startsAt, endsAt, sign: labTokens(sessionKey) })
  await warmUp(proxy, dropId, firstArrival)
  const recorder = new Recorder(proxy)
  await send(recorder)
  await proxy.close()
  process.stdout.write(JSON.stringify(recorder.records))
}
