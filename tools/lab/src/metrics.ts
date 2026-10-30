import { type Contender, earlierLoserShare, pairInversionRate } from '@szechuan/invariants'
import { capacityWindow, isHold, type LatencySummary, latencyFromSchedule, purchaseAnswer, type RequestRecord, summarize } from '@szechuan/loadgen'

export interface Fairness {
  earlierLoserShare: number
  pairInversionRate: number
}

export interface Requests {
  count: number
  errorShare: number
  busyShare: number
  rejected: number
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
  scheduleLagP99Ms: number
  fairness: { arrival: Fairness; firstRequest: Fairness }
}

export interface CapacityMetrics {
  offered: number
  achieved: number
  latency: LatencySummary
  queue: LatencySummary
  notHeld: { busy: number; failed: number; otherAnswers: number }
  sustained: boolean
  requests: Requests
  scheduleLagP99Ms: number
}

interface Buyer {
  fate: 'won' | 'lost' | 'gave_up'
  arrivedAt: number
  firstHeardAt: number | undefined
}

const lagLimitMs = 20
const sustainedP99Ms = 100
const sustainedShare = 0.95

function answerOf(record: RequestRecord) {
  return record.delivery === 'answered' ? purchaseAnswer(record.answer) : undefined
}

function heardAnswerOf(record: RequestRecord) {
  return answerOf(record) ?? (record.late ? purchaseAnswer(record.late.answer) : undefined)
}

function gotHold(record: RequestRecord): boolean {
  return isHold(heardAnswerOf(record))
}

function toldNo(record: RequestRecord): boolean {
  const outcome = heardAnswerOf(record)?.outcome
  return outcome === 'sold_out' || outcome === 'ended'
}

function busy(record: RequestRecord): boolean {
  return record.delivery === 'answered' && record.status === 503
}

function failed(record: RequestRecord): boolean {
  return record.delivery !== 'answered' || (record.status !== null && record.status >= 500 && record.status !== 503)
}

function rejected(record: RequestRecord): boolean {
  return record.delivery === 'answered' && (record.status === 400 || record.status === 401 || record.status === 404)
}

function share(records: readonly RequestRecord[], matches: (record: RequestRecord) => boolean): number {
  return records.length === 0 ? 0 : records.filter(matches).length / records.length
}

function latencies(records: readonly RequestRecord[]): LatencySummary {
  return summarize(records.map(latencyFromSchedule))
}

function queueWaits(records: readonly RequestRecord[]): LatencySummary {
  return summarize(records.map((record) => (record.leftQueueAt ?? record.endedAt) - record.sentAt))
}

function scheduleLagP99Ms(purchases: readonly RequestRecord[]): number {
  return summarize(purchases.map((record) => record.sentAt - record.scheduledAt)).p99
}

function requests(records: readonly RequestRecord[]): Requests {
  return { count: records.length, errorShare: share(records, failed), busyShare: share(records, busy), rejected: records.filter(rejected).length }
}

function fairness(contenders: readonly Contender[]): Fairness {
  return { earlierLoserShare: earlierLoserShare(contenders), pairInversionRate: pairInversionRate(contenders) }
}

function heardAfterTheStart(record: RequestRecord): boolean {
  const answer = heardAnswerOf(record)
  return answer !== undefined && answer.outcome !== 'not_started'
}

function buyers(purchases: readonly RequestRecord[], startsAt: number): Buyer[] {
  const byBuyer = Map.groupBy(purchases, (record) => record.buyer)
  return [...byBuyer.values()].map((own) => {
    const fate = own.some(gotHold) ? 'won' : own.some(toldNo) ? 'lost' : 'gave_up'
    const heard = own.flatMap((record) => (heardAfterTheStart(record) && record.leftQueueAt !== null ? [Math.max(startsAt, record.leftQueueAt)] : []))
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
      winners: latencies(purchases.filter((record) => answerOf(record)?.outcome === 'held')),
      losers: latencies(purchases.filter((record) => record.delivery === 'answered' && toldNo(record))),
      queue: queueWaits(purchases),
    },
    pay: latencies(records.filter((record) => record.type === 'pay')),
    requests: requests(records),
    scheduleLagP99Ms: scheduleLagP99Ms(purchases),
    fairness: {
      arrival: fairness(contending.map((buyer) => ({ at: buyer.arrivedAt, won: buyer.fate === 'won' }))),
      firstRequest: fairness(contending.flatMap((buyer) => (buyer.firstHeardAt === undefined ? [] : [{ at: buyer.firstHeardAt, won: buyer.fate === 'won' }]))),
    },
  }
}

export function capacityMetrics(records: readonly RequestRecord[], startsAt: number, offered: number): CapacityMetrics {
  const from = startsAt + capacityWindow.warmUpMs
  const to = from + capacityWindow.measuredMs
  const held = records.filter((record) => answerOf(record)?.outcome === 'held')
  const measured = records.filter((record) => record.scheduledAt >= from && record.scheduledAt < to)
  const measuredHeld = measured.filter((record) => answerOf(record)?.outcome === 'held').length
  const notHeld = { busy: measured.filter(busy).length, failed: measured.filter(failed).length }
  const latency = latencies(measured)
  const achieved = held.filter((record) => record.endedAt >= from && record.endedAt < to).length / (capacityWindow.measuredMs / 1000)
  return {
    offered,
    achieved,
    latency,
    queue: queueWaits(measured),
    notHeld: { ...notHeld, otherAnswers: measured.length - measuredHeld - notHeld.busy - notHeld.failed },
    sustained: latency.p99 < sustainedP99Ms && measuredHeld === measured.length && achieved >= sustainedShare * offered,
    requests: requests(records),
    scheduleLagP99Ms: scheduleLagP99Ms(records),
  }
}

export type Signals = Pick<DropMetrics, 'scheduleLagP99Ms' | 'requests'>

export function invalidity({ scheduleLagP99Ms: lag, requests: { rejected: refused } }: Signals): string[] {
  return [
    ...(lag < lagLimitMs ? [] : [`the generator's schedule lag was ${lag.toFixed(1)} ms at p99, over ${String(lagLimitMs)} ms`]),
    ...(refused === 0 ? [] : [`the API refused ${String(refused)} requests as malformed, unauthorized or not found, so the harness sent something wrong`]),
  ]
}
