import { gapsBetween } from './gaps.ts'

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

export interface Outage {
  downSince: number
  answerSentAt: number
  answeredAt: number
  lostSince: number | null
}

export const slotSampleEveryMs = 100
export const anyRunBoundMs = 12_000

const sparseAfterMs = (slotSampleEveryMs * 5) / 2

function gapProblem(gapMs: number, outage: Outage | undefined): string | null {
  const gap = `the slot sampler went ${String(gapMs)} ms without a sample`
  if (!outage) return gapMs <= sparseAfterMs ? null : `${gap}, more than the one missed sample the release bound allows`
  const outageMs = outage.answeredAt - outage.downSince
  if (gapMs > anyRunBoundMs) return `${gap} across Redis's outage, past the reconciler's ${String(anyRunBoundMs / 1000)} s bound`
  if (gapMs > outageMs + sparseAfterMs) return `${gap} across Redis's outage of ${String(outageMs)} ms, more than the outage and one missed sample`
  return null
}

export function sparseSlotSamples(times: readonly number[], from: number, to: number, outages: readonly Outage[]): string | null {
  const unexcused = [...outages]
  for (const gap of gapsBetween(times, from, to)) {
    const gapMs = gap.to - gap.from
    const across = gapMs > sparseAfterMs ? unexcused.findIndex(({ downSince, answeredAt }) => downSince < gap.to && answeredAt > gap.from) : -1
    const [outage] = across === -1 ? [] : unexcused.splice(across, 1)
    const problem = gapProblem(gapMs, outage)
    if (problem) return problem
  }
  return null
}

export function redisKeysOf(dropId: number) {
  const drop = `drop:${String(dropId)}`
  return { ready: `${drop}:ready`, free: `${drop}:free`, claims: `${drop}:claims`, pending: `${drop}:pending`, ended: `${drop}:ended` }
}

function isWholeNumbers(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && /^\d+$/.test(item))
}

export function freeSlotsFrom(dropId: number, members: readonly string[]): number[] {
  if (!isWholeNumbers(members)) throw new Error(`the free set of drop ${String(dropId)} read back as ${members.join(' ')}`)
  return members.map(Number)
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
