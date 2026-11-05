import { type Contender, earlierLoserShare, pairInversionRate } from '@szechuan/invariants'
import {
  capacityWindow,
  isHold,
  type LatencySummary,
  latencyFromSchedule,
  payAnswer,
  purchaseAnswer,
  queueWait,
  type RequestRecord,
  summarize,
} from '@szechuan/loadgen'

export interface Fairness {
  earlierLoserShare: number | null
  pairInversionRate: number | null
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
  bought: number
  losers: number
  gaveUp: number
  purchasesPerHuman: number
  timeToSellOutMs: number | null
  timeToEndMs: number
  purchase: { all: LatencySummary; held: LatencySummary; toldNo: LatencySummary; decision: LatencySummary; queue: LatencySummary }
  pay: LatencySummary
  requests: Requests
  polls: Requests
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

function heardBody(record: RequestRecord): unknown {
  return record.delivery === 'answered' ? record.answer : record.late?.answer
}

function heardAnswerOf(record: RequestRecord) {
  return purchaseAnswer(heardBody(record))
}

function heldNow(record: RequestRecord): boolean {
  return answerOf(record)?.outcome === 'held'
}

function gotHold(record: RequestRecord): boolean {
  return isHold(heardAnswerOf(record))
}

function saysNo(outcome: string | undefined): boolean {
  return outcome === 'sold_out' || outcome === 'ended'
}

function toldNo(record: RequestRecord): boolean {
  return saysNo(heardAnswerOf(record)?.outcome)
}

function toldNoNow(record: RequestRecord): boolean {
  return saysNo(answerOf(record)?.outcome)
}

function paid(record: RequestRecord): boolean {
  return payAnswer(heardBody(record))?.outcome === 'confirmed'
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
  return summarize(records.map(queueWait))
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

function heardFrom(record: RequestRecord): boolean {
  return gotHold(record) || toldNo(record) || heardAnswerOf(record)?.outcome === 'queued'
}

function decisionLatency(own: readonly RequestRecord[]): number | undefined {
  let queuedAt: number | undefined
  let lastNo: number | undefined
  for (const record of own) {
    if (record.type === 'purchase' && answerOf(record)?.outcome === 'queued') {
      queuedAt = record.scheduledAt
      continue
    }
    const from = record.type === 'purchase' ? record.scheduledAt : queuedAt
    if (from === undefined) continue
    if (heldNow(record)) return record.endedAt - from
    if (toldNoNow(record)) lastNo = record.endedAt - from
  }
  return lastNo
}

function decisionLatencies(asks: readonly RequestRecord[]): number[] {
  const byBuyer = Map.groupBy(
    [...asks].sort((a, b) => a.sentAt - b.sentAt),
    (record) => record.buyer,
  )
  return [...byBuyer.values()].flatMap((own) => decisionLatency(own) ?? [])
}

function buyers(asks: readonly RequestRecord[], startsAt: number): Buyer[] {
  const byBuyer = Map.groupBy(asks, (record) => record.buyer)
  return [...byBuyer.values()].map((own) => {
    const fate = own.some(gotHold) ? 'won' : own.some(toldNo) ? 'lost' : 'gave_up'
    const heard = own.flatMap((record) => (heardFrom(record) && record.leftQueueAt !== null ? [Math.max(startsAt, record.leftQueueAt)] : []))
    return {
      fate,
      arrivedAt: Math.max(startsAt, Math.min(...own.map((record) => record.scheduledAt))),
      firstHeardAt: heard.length === 0 ? undefined : Math.min(...heard),
    }
  })
}

export function dropMetrics(records: readonly RequestRecord[], startsAt: number, soldOutAt: number | null, endedAt: number): DropMetrics {
  const purchases = records.filter((record) => record.type === 'purchase')
  const asks = records.filter((record) => record.type === 'purchase' || record.type === 'poll')
  const polls = records.filter((record) => record.type === 'poll')
  const pays = records.filter((record) => record.type === 'pay')
  const everyone = buyers(asks, startsAt)
  return {
    humans: everyone.length,
    winners: everyone.filter((buyer) => buyer.fate === 'won').length,
    bought: new Set(pays.filter(paid).map((record) => record.buyer)).size,
    losers: everyone.filter((buyer) => buyer.fate === 'lost').length,
    gaveUp: everyone.filter((buyer) => buyer.fate === 'gave_up').length,
    purchasesPerHuman: everyone.length === 0 ? 0 : purchases.length / everyone.length,
    timeToSellOutMs: soldOutAt === null ? null : soldOutAt - startsAt,
    timeToEndMs: endedAt - startsAt,
    purchase: {
      all: latencies(purchases),
      held: latencies(purchases.filter(heldNow)),
      toldNo: latencies(purchases.filter(toldNoNow)),
      decision: summarize(decisionLatencies(asks)),
      queue: queueWaits(purchases),
    },
    pay: latencies(pays),
    requests: requests(records.filter((record) => record.type !== 'poll')),
    polls: requests(polls),
    scheduleLagP99Ms: scheduleLagP99Ms(purchases),
    fairness: {
      arrival: fairness(everyone.map((buyer) => ({ at: buyer.arrivedAt, won: buyer.fate === 'won' }))),
      firstRequest: fairness(everyone.flatMap((buyer) => (buyer.firstHeardAt === undefined ? [] : [{ at: buyer.firstHeardAt, won: buyer.fate === 'won' }]))),
    },
  }
}

export function capacityMetrics(records: readonly RequestRecord[], startsAt: number, offered: number): CapacityMetrics {
  const from = startsAt + capacityWindow.warmUpMs
  const to = from + capacityWindow.measuredMs
  const held = records.filter(heldNow)
  const measured = records.filter((record) => record.scheduledAt >= from && record.scheduledAt < to)
  const measuredHeld = measured.filter(heldNow).length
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

export type Signals = Pick<DropMetrics, 'scheduleLagP99Ms' | 'requests'> & Partial<Pick<DropMetrics, 'polls'>>

export function invalidity({ scheduleLagP99Ms: lag, requests, polls }: Signals): string[] {
  const refused = requests.rejected + (polls?.rejected ?? 0)
  return [
    ...(lag < lagLimitMs ? [] : [`the generator's schedule lag was ${lag.toFixed(1)} ms at p99, over ${String(lagLimitMs)} ms`]),
    ...(refused === 0 ? [] : [`the API refused ${String(refused)} requests as malformed, unauthorized or not found, so the harness sent something wrong`]),
  ]
}
