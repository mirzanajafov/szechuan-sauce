export interface SlotSample {
  at: number
  free: ReadonlySet<number>
  pending: ReadonlyMap<number, number>
}

export interface SlotSampling {
  from: number
  to: number
  samples: readonly SlotSample[]
}

export const slotSampleScript =
  "local now = redis.call('TIME') return {now[1], now[2], redis.call('SMEMBERS', KEYS[1]), redis.call('ZRANGE', KEYS[2], 0, -1, 'WITHSCORES')}"

export const slotSampleEveryMs = 100

const sparseAfterMs = (slotSampleEveryMs * 5) / 2

export function sparseSlotSamples(longestGapMs: number | null): string | null {
  if (longestGapMs === null || longestGapMs <= sparseAfterMs) return null
  return `the slot sampler went ${String(longestGapMs)} ms without a sample, more than the one missed sample the release bound allows`
}

export function redisKeysOf(dropId: number) {
  const drop = `drop:${String(dropId)}`
  return { ready: `${drop}:ready`, free: `${drop}:free`, pending: `${drop}:pending` }
}

function isWholeNumbers(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && /^\d+$/.test(item))
}

export function parseSlotSample(reply: unknown): SlotSample {
  if (!Array.isArray(reply) || reply.length !== 4) throw new Error(`a slot sample is four values, got ${JSON.stringify(reply)}`)
  const values: unknown[] = reply
  const [seconds, micros, free, pending] = values
  if (!isWholeNumbers([seconds, micros]) || !isWholeNumbers(free) || !isWholeNumbers(pending) || pending.length % 2 !== 0) {
    throw new Error(`a slot sample has the wrong shape: ${JSON.stringify(reply)}`)
  }
  const claims = new Map<number, number>()
  for (let index = 0; index < pending.length; index += 2) claims.set(Number(pending[index]), Number(pending[index + 1]))
  return { at: Number(seconds) * 1000 + Math.floor(Number(micros) / 1000), free: new Set(free.map(Number)), pending: claims }
}
