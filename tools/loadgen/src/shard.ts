import type { Shard } from './arguments.ts'
import { now, sleepUntil } from './clock.ts'
import { fields } from './json.ts'
import { connectionsPerInstance, ProxyLayer } from './proxy.ts'
import { Recorder } from './records.ts'
import { constantArrivals } from './schedule.ts'

const warmUpRate = 250
const warmUpMs = 2000
const warmUpLeadMs = 3000

export function owns(shard: Shard, buyer: number): boolean {
  return buyer % shard.of === shard.index
}

export function shardProxy(origins: string, shard: Shard): { proxy: ProxyLayer; inFlight: number } {
  const instances = origins.split(',')
  const connections = Math.floor(connectionsPerInstance / shard.of)
  return { proxy: new ProxyLayer(instances, connections), inFlight: connections * instances.length }
}

function readDrop(recorder: Recorder, dropId: number, at: number) {
  return recorder.send(-1, 'probe', null, { method: 'GET', path: `/drops/${String(dropId)}`, headers: {} }, at)
}

export async function startOf(proxy: ProxyLayer, dropId: number): Promise<number> {
  const record = await readDrop(new Recorder(proxy), dropId, now())
  const startsAt = fields(record.answer)?.startsAt
  if (record.status !== 200 || typeof startsAt !== 'string') throw new Error(`drop ${String(dropId)} could not be read: ${JSON.stringify(record.answer)}`)
  return Date.parse(startsAt)
}

export async function warmUp(proxy: ProxyLayer, inFlight: number, dropId: number, firstArrival: number): Promise<void> {
  const recorder = new Recorder(proxy)
  const startsAt = Math.max(now(), firstArrival - warmUpLeadMs)
  await Promise.all(
    constantArrivals(warmUpRate, warmUpMs).map(async (offset) => {
      await sleepUntil(startsAt + offset)
      await readDrop(recorder, dropId, startsAt + offset)
    }),
  )
  await Promise.all(Array.from({ length: inFlight }, () => readDrop(recorder, dropId, now())))
  if (now() > firstArrival) throw new Error(`the warm-up ended ${String(Math.round(now() - firstArrival))} ms after the first arrival`)
}
