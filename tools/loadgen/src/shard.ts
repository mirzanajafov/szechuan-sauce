import { fields } from './answers.ts'
import { now, sleepUntil } from './clock.ts'
import { ProxyLayer } from './proxy.ts'
import { Recorder } from './records.ts'
import { constantArrivals } from './schedule.ts'

const connectionsPerInstance = 256
const warmUpRate = 250
const warmUpMs = 2000

export interface Shard {
  index: number
  of: number
}

export function positive(value: string | undefined, usage: string): number {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) throw new Error(usage)
  return Number(value)
}

export function shardOf(value: string | undefined, usage: string): Shard {
  const [index, of] = (value ?? '').split('/').map(Number)
  if (index === undefined || of === undefined || !Number.isInteger(index) || !Number.isInteger(of) || index < 0 || index >= of) throw new Error(usage)
  return { index, of }
}

export function owns(shard: Shard, buyer: number): boolean {
  return buyer % shard.of === shard.index
}

export function shardProxy(origins: string, shard: Shard): ProxyLayer {
  return new ProxyLayer(origins.split(','), Math.floor(connectionsPerInstance / shard.of))
}

export async function startOf(proxy: ProxyLayer, dropId: number): Promise<number> {
  const record = await new Recorder(proxy).send(-1, 'probe', null, { method: 'GET', path: `/drops/${String(dropId)}`, headers: {} }, now())
  const startsAt = fields(record.answer)?.startsAt
  if (record.status !== 200 || typeof startsAt !== 'string') throw new Error(`drop ${String(dropId)} could not be read: ${JSON.stringify(record.answer)}`)
  return Date.parse(startsAt)
}

export async function warmUp(proxy: ProxyLayer, dropId: number, firstArrival: number): Promise<void> {
  const recorder = new Recorder(proxy)
  const startsAt = now()
  await Promise.all(
    constantArrivals(warmUpRate, warmUpMs).map(async (offset, index) => {
      await sleepUntil(startsAt + offset)
      await recorder.send(index, 'probe', null, { method: 'GET', path: `/drops/${String(dropId)}`, headers: {} }, startsAt + offset)
    }),
  )
  if (now() > firstArrival) throw new Error(`the warm-up ended ${String(Math.round(now() - firstArrival))} ms after the first arrival`)
}
