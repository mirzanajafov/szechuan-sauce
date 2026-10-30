import { type Contender, earlierLoserShare, pairInversionRate } from '@szechuan/invariants'
import { capacityWindow, type LatencySummary, purchaseAnswer, type RequestRecord, summarize } from '@szechuan/loadgen'

export interface Fairness {
  earlierLoserShare: number
  pairInversionRate: number
}

export interface Requests {
  count: number
  errorShare: number
  busyShare: number
  scheduleLagP99Ms: number
}

export interface DropMetrics {
  humans: number
  winners: number
  losers: number
  gaveUp: number
  purchasesPerHuman: number
  timeToSellOutMs: number | null
  timeToEndMs: number
  purchase: { winners: LatencySummary; losers: LatencySummary; queue: LatencySummary }
  pay: LatencySummary
  requests: Requests
  fairness: { arrival: Fairness; firstRequest: Fairness }
}

export interface CapacityMetrics {
  offered: number
  achieved: number
  latency: LatencySummary
  queue: LatencySummary
  notHeld: { busy: number; failed: number; refused: number }
  sustained: boolean
  requests: Requests
}

interface Buyer {
  fate: 'won' | 'lost' | 'gave_up'
  arrivedAt: number
  firstHeardAt: number | undefined
}

const lagLimitMs = 20
const sustainedP99Ms = 100
const sustainedShare = 0.95

function outcomeOf(record: RequestRecord): string | undefined {
  return record.delivery === 'answered' ? purchaseAnswer(record.answer)?.outcome : undefined
}

function holds(record: RequestRecord): boolean {
  const outcome = outcomeOf(record)
  return outcome === 'held' || outcome === 'replay' || outcome === 'already_reserved'
}

function toldNo(record: RequestRecord): boolean {
  const answer = record.delivery === 'answered' ? purchaseAnswer(record.answer) : undefined
  return (answer?.outcome === 'sold_out' && answer.final) || answer?.outcome === 'ended'
}

function busy(record: RequestRecord): boolean {
  return record.delivery === 'answered' && record.status === 503
}

function failed(record: RequestRecord): boolean {
  return record.delivery !== 'answered' || (record.status !== null && record.status >= 500 && record.status !== 503)
}

function share(records: readonly RequestRecord[], matches: (record: RequestRecord) => boolean): number {
  return records.length === 0 ? 0 : records.filter(matches).length / records.length
}

function latencies(records: readonly RequestRecord[]): LatencySummary {
  return summarize(records.map((record) => record.endedAt - record.scheduledAt))
}

function queueWaits(records: readonly RequestRecord[]): LatencySummary {
  return summarize(records.flatMap((record) => (record.leftQueueAt === null ? [] : [record.leftQueueAt - record.scheduledAt])))
}

function requests(records: readonly RequestRecord[]): Requests {
  return {
    count: records.length,
    errorShare: share(records, failed),
    busyShare: share(records, busy),
    scheduleLagP99Ms: summarize(records.map((record) => record.sentAt - record.scheduledAt)).p99,
  }
}

function fairness(contenders: readonly Contender[]): Fairness {
  return { earlierLoserShare: earlierLoserShare(contenders), pairInversionRate: pairInversionRate(contenders) }
}

function buyers(purchases: readonly RequestRecord[], startsAt: number): Buyer[] {
  const byBuyer = Map.groupBy(purchases, (record) => record.buyer)
  return [...byBuyer.values()].map((own) => {
    const fate = own.some(holds) ? 'won' : own.some(toldNo) ? 'lost' : 'gave_up'
    const heard = own.flatMap((record) => (record.leftQueueAt !== null && record.leftQueueAt >= startsAt ? [record.leftQueueAt] : []))
    return {
      fate,
      arrivedAt: Math.max(startsAt, Math.min(...own.map((record) => record.scheduledAt))),
      firstHeardAt: heard.length === 0 ? undefined : Math.min(...heard),
    }
  })
}

export function dropMetrics(records: readonly RequestRecord[], startsAt: number, soldOutAt: number | null, endedAt: number): DropMetrics {
  const purchases = records.filter((record) => record.type === 'purchase')
  const everyone = buyers(purchases, startsAt)
  const contending = everyone.filter((buyer) => buyer.fate !== 'gave_up')
  return {
    humans: everyone.length,
    winners: everyone.filter((buyer) => buyer.fate === 'won').length,
    losers: everyone.filter((buyer) => buyer.fate === 'lost').length,
    gaveUp: everyone.filter((buyer) => buyer.fate === 'gave_up').length,
    purchasesPerHuman: everyone.length === 0 ? 0 : purchases.length / everyone.length,
    timeToSellOutMs: soldOutAt === null ? null : soldOutAt - startsAt,
    timeToEndMs: endedAt - startsAt,
    purchase: {
      winners: latencies(purchases.filter((record) => outcomeOf(record) === 'held')),
      losers: latencies(purchases.filter((record) => outcomeOf(record) === 'sold_out')),
      queue: queueWaits(purchases),
    },
    pay: latencies(records.filter((record) => record.type === 'pay')),
    requests: requests(records),
    fairness: {
      arrival: fairness(contending.map((buyer) => ({ at: buyer.arrivedAt, won: buyer.fate === 'won' }))),
      firstRequest: fairness(contending.flatMap((buyer) => (buyer.firstHeardAt === undefined ? [] : [{ at: buyer.firstHeardAt, won: buyer.fate === 'won' }]))),
    },
  }
}

export function capacityMetrics(records: readonly RequestRecord[], startsAt: number, offered: number): CapacityMetrics {
  const from = startsAt + capacityWindow.warmUpMs
  const measured = records.filter((record) => record.scheduledAt >= from && record.scheduledAt < from + capacityWindow.measuredMs)
  const held = measured.filter((record) => outcomeOf(record) === 'held').length
  const notHeld = { busy: measured.filter(busy).length, failed: measured.filter(failed).length }
  const latency = latencies(measured)
  const achieved = held / (capacityWindow.measuredMs / 1000)
  return {
    offered,
    achieved,
    latency,
    queue: queueWaits(measured),
    notHeld: { ...notHeld, refused: measured.length - held - notHeld.busy - notHeld.failed },
    sustained: latency.p99 < sustainedP99Ms && held === measured.length && achieved >= sustainedShare * offered,
    requests: requests(records),
  }
}

export function lagged(metrics: { requests: Requests }): string[] {
  const lag = metrics.requests.scheduleLagP99Ms
  return lag < lagLimitMs ? [] : [`the generator's schedule lag was ${lag.toFixed(1)} ms at p99, over ${String(lagLimitMs)} ms`]
}
