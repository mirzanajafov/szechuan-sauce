import { fields, isHold, joinAnswer, payAnswer, purchaseAnswer, statusAnswer } from '@szechuan/contracts'
import { type Contender, earlierLoserShare, pairInversionRate } from '@szechuan/invariants'
import {
  type Actor,
  capacityWindow,
  claimsOf,
  giveUpOnSoldOutMs,
  heardBody,
  type LatencySummary,
  latencyFromSchedule,
  queueWait,
  type RequestRecord,
  scheduleLag,
  summarize,
} from '@szechuan/loadgen'
import type { Timed } from './timed.ts'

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
  room?: RoomMetrics
  turnedAway?: TurnedAway
  bots?: BotShares
}

export interface TurnedAway {
  capped: number
  rateLimited: number
}

type Persona = Exclude<Actor, 'human'>

interface Shares {
  holds: number
  orders: number
}

interface PersonaShares extends Shares {
  accounts: number
  pressed: number
  firstPressNotStarted: number
  rateLimited: Partial<Record<RequestRecord['type'], number>>
}

export interface BotShares extends Shares {
  byPersona: Partial<Record<Persona, PersonaShares>>
}

export interface RoomMetrics {
  requests: Requests
  humans: number
  joined: number
  admitted: number
  lapsed: number
  arrivalToAdmission: LatencySummary
  pollsPerHuman: number
  tooEarly: number
  lineFairness: Fairness
  joinFairness: Fairness
}

export interface Phase {
  requests: Requests
  undecidedShare: number
  latency: LatencySummary
}

export interface PhaseLags {
  before: number | null
  during: number | null
  after: number | null
}

export interface Phases {
  all: Phase | null
  before: Phase | null
  during: Phase | null
  after: Phase | null
  scheduleLagP99Ms: PhaseLags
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
  id: number
  fate: 'won' | 'lost' | 'gave_up'
  arrivedAt: number
  firstHeardAt: number | undefined
  decisionMs: number | undefined
}

const lagLimitMs = 20
const faultLagLimitMs = 50
const sustainedP99Ms = 100
const sustainedShare = 0.95

function answerOf(record: RequestRecord) {
  return record.delivery === 'answered' ? purchaseAnswer(record.answer) : undefined
}

function heardAnswerOf(record: RequestRecord) {
  return purchaseAnswer(heardBody(record))
}

export function heldNow(record: RequestRecord): boolean {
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

function scheduleLagP99Ms(scheduled: readonly Pick<RequestRecord, 'scheduledAt' | 'sentAt'>[]): number {
  return summarize(scheduled.map(scheduleLag)).p99
}

function inTheRoom(record: RequestRecord): boolean {
  return record.type === 'challenge' || record.type === 'join' || record.type === 'status'
}

function lineKeyOf(join: RequestRecord): number | undefined {
  const answer = joinAnswer(join.answer)
  if (answer?.outcome !== 'joined') return undefined
  const key = fields(claimsOf(answer.ticket))?.key
  return typeof key === 'number' ? key : undefined
}

function lineEntryOf(record: RequestRecord): { key: number; joinedAt: number } | undefined {
  const key = record.type === 'join' ? lineKeyOf(record) : undefined
  return key === undefined ? undefined : { key, joinedAt: record.scheduledAt }
}

function refusedInTheRoom(record: RequestRecord): boolean {
  return rejected(record) || (record.delivery === 'answered' && record.status === 403 && !capped(record))
}

function roomMetrics(records: readonly RequestRecord[], startsAt: number, winners: ReadonlySet<number>): RoomMetrics | undefined {
  const visits = records.filter(inTheRoom)
  if (visits.length === 0) return undefined
  const visitors = [...Map.groupBy(visits, (record) => record.buyer)].map(([buyer, own]) => {
    const statuses = own.filter((record) => record.type === 'status')
    const told = (outcome: string) => statuses.find((record) => statusAnswer(record.answer)?.outcome === outcome)
    const [entry] = own.flatMap((record) => lineEntryOf(record) ?? []).sort((a, b) => a.joinedAt - b.joinedAt)
    return {
      won: winners.has(buyer),
      arrivedAt: arrivalOf(own, startsAt),
      lineKey: entry?.key,
      joinedAt: entry?.joinedAt,
      admittedAt: told('admitted')?.endedAt,
      lapsed: told('lapsed') !== undefined,
      polls: statuses.length,
      tooEarly: statuses.filter((record) => record.status === 429).length,
    }
  })
  return {
    requests: requests(visits, refusedInTheRoom),
    humans: visitors.length,
    joined: visitors.filter((visitor) => visitor.lineKey !== undefined).length,
    admitted: visitors.filter((visitor) => visitor.admittedAt !== undefined).length,
    lapsed: visitors.filter((visitor) => visitor.lapsed).length,
    arrivalToAdmission: summarize(visitors.flatMap((visitor) => (visitor.admittedAt === undefined ? [] : [visitor.admittedAt - visitor.arrivedAt]))),
    pollsPerHuman: visitors.reduce((sum, visitor) => sum + visitor.polls, 0) / visitors.length,
    tooEarly: visitors.reduce((sum, visitor) => sum + visitor.tooEarly, 0),
    lineFairness: fairness(visitors.flatMap((visitor) => (visitor.lineKey === undefined ? [] : [{ at: visitor.lineKey, won: visitor.won }]))),
    joinFairness: fairness(visitors.flatMap((visitor) => (visitor.joinedAt === undefined ? [] : [{ at: visitor.joinedAt, won: visitor.won }]))),
  }
}

function requests(records: readonly RequestRecord[], refused: (record: RequestRecord) => boolean = rejected): Requests {
  return { count: records.length, errorShare: share(records, failed), busyShare: share(records, busy), rejected: records.filter(refused).length }
}

function fairness(contenders: readonly Contender[]): Fairness {
  return { earlierLoserShare: earlierLoserShare(contenders), pairInversionRate: pairInversionRate(contenders) }
}

function heardFrom(record: RequestRecord): boolean {
  return gotHold(record) || toldNo(record) || heardAnswerOf(record)?.outcome === 'queued'
}

type PollsByRequest = ReadonlyMap<string | undefined, readonly RequestRecord[]>

function pollsByRequest(records: readonly RequestRecord[]): PollsByRequest {
  return Map.groupBy(
    records.filter((record) => record.type === 'poll').sort((a, b) => a.sentAt - b.sentAt),
    (poll) => poll.requestId,
  )
}

function finalAnswerOf(purchase: RequestRecord, polls: PollsByRequest): RequestRecord | undefined {
  const answer = answerOf(purchase)
  if (answer?.outcome !== 'queued') return purchase
  const own = polls.get(answer.requestId) ?? []
  const decided = own.find((poll) => decidesAPoll(poll))
  const last = own.at(-1)
  return decided ?? (last && (failed(last) || busy(last)) ? last : undefined)
}

function decidesAPoll(poll: RequestRecord): boolean {
  const answer = answerOf(poll)
  return isHold(answer) || answer?.outcome === 'sold_out'
}

function decisionLatency(own: readonly RequestRecord[], polls: PollsByRequest): number | undefined {
  const purchases = own.filter((record) => record.type === 'purchase')
  const [first] = purchases
  let soldOutSince: number | undefined
  for (const purchase of purchases) {
    const answered = finalAnswerOf(purchase, polls)
    const answer = answered && answerOf(answered)
    if (!first || !answered || !answer) continue
    if ((answered.type === 'poll' && decidesAPoll(answered)) || isHold(answer) || answer.outcome === 'ended') return answered.endedAt - first.scheduledAt
    if (answer.outcome !== 'sold_out') continue
    soldOutSince ??= answered.endedAt
    if (answer.final || answered.endedAt - soldOutSince > giveUpOnSoldOutMs) return answered.endedAt - first.scheduledAt
  }
  return undefined
}

function arrivalOf(own: readonly RequestRecord[], startsAt: number): number {
  return Math.max(startsAt, Math.min(...own.map((record) => record.scheduledAt)))
}

function buyers(asks: readonly RequestRecord[], startsAt: number, polls: PollsByRequest): Buyer[] {
  const byBuyer = Map.groupBy(
    [...asks].sort((a, b) => a.sentAt - b.sentAt),
    (record) => record.buyer,
  )
  return [...byBuyer].map(([id, own]) => {
    const fate = own.some(gotHold) ? 'won' : own.some(toldNo) ? 'lost' : 'gave_up'
    const heard = own.flatMap((record) => (heardFrom(record) && record.leftQueueAt !== null ? [Math.max(startsAt, record.leftQueueAt)] : []))
    return {
      id,
      fate,
      arrivedAt: arrivalOf(own, startsAt),
      firstHeardAt: heard.length === 0 ? undefined : Math.min(...heard),
      decisionMs: decisionLatency(own, polls),
    }
  })
}

export function humansOf(records: readonly RequestRecord[]): RequestRecord[] {
  return records.filter((record) => record.actor === 'human')
}

function byBot(record: RequestRecord): record is RequestRecord & { actor: Persona } {
  return record.actor !== null && record.actor !== 'human'
}

function capped(record: RequestRecord): boolean {
  return record.type === 'join' && joinAnswer(record.answer)?.outcome === 'capped'
}

function rateLimited(record: RequestRecord): boolean {
  return record.status === 429 && fields(record.answer)?.outcome === 'rate_limited'
}

function turnedAway(humans: readonly RequestRecord[]): TurnedAway | undefined {
  const away = { capped: new Set(humans.filter(capped).map((record) => record.buyer)).size, rateLimited: humans.filter(rateLimited).length }
  return away.capped + away.rateLimited > 0 ? away : undefined
}

function botShares(records: readonly RequestRecord[]): BotShares | undefined {
  const bots = records.filter(byBot)
  if (bots.length === 0) return undefined
  const holders = (of: readonly RequestRecord[]) => new Set(of.filter(gotHold).map((record) => record.buyer)).size
  const payers = (of: readonly RequestRecord[]) => new Set(of.filter(paid).map((record) => record.buyer)).size
  const [everyHolder, everyPayer] = [holders(records), payers(records)]
  const sharesOf = (of: readonly RequestRecord[]): Shares => ({
    holds: everyHolder === 0 ? 0 : holders(of) / everyHolder,
    orders: everyPayer === 0 ? 0 : payers(of) / everyPayer,
  })
  const personaSharesOf = (of: readonly RequestRecord[]): PersonaShares => {
    const presses = Map.groupBy(
      of.filter((record) => record.type === 'purchase').toSorted((a, b) => a.scheduledAt - b.scheduledAt),
      (record) => record.buyer,
    )
    return {
      ...sharesOf(of),
      accounts: new Set(of.filter((record) => record.type !== 'signup').map((record) => record.buyer)).size,
      pressed: presses.size,
      firstPressNotStarted: [...presses.values()].filter(([first]) => first !== undefined && answerOf(first)?.outcome === 'not_started').length,
      rateLimited: Object.fromEntries([...Map.groupBy(of.filter(rateLimited), (record) => record.type)].map(([type, limited]) => [type, limited.length])),
    }
  }
  const personas = Map.groupBy(bots, (record) => record.actor)
  return { ...sharesOf(bots), byPersona: Object.fromEntries([...personas].map(([persona, of]) => [persona, personaSharesOf(of)])) }
}

export function dropMetrics(everyRecord: readonly RequestRecord[], startsAt: number, soldOutAt: number | null, endedAt: number): DropMetrics {
  const records = humansOf(everyRecord)
  const bots = botShares(everyRecord)
  const away = turnedAway(records)
  const purchases = records.filter((record) => record.type === 'purchase')
  const asks = records.filter((record) => record.type === 'purchase' || record.type === 'poll' || inTheRoom(record))
  const polls = records.filter((record) => record.type === 'poll')
  const pays = records.filter((record) => record.type === 'pay')
  const everyone = buyers(asks, startsAt, pollsByRequest(records))
  const room = roomMetrics(records, startsAt, new Set(everyone.flatMap((buyer) => (buyer.fate === 'won' ? [buyer.id] : []))))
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
      decision: summarize(everyone.flatMap((buyer) => buyer.decisionMs ?? [])),
      queue: queueWaits(purchases),
    },
    pay: latencies(pays),
    requests: requests(records.filter((record) => record.type !== 'poll' && !inTheRoom(record))),
    polls: requests(polls),
    scheduleLagP99Ms: scheduleLagP99Ms(scheduledSends(everyRecord)),
    fairness: {
      arrival: fairness(everyone.map((buyer) => ({ at: buyer.arrivedAt, won: buyer.fate === 'won' }))),
      firstRequest: fairness(everyone.flatMap((buyer) => (buyer.firstHeardAt === undefined ? [] : [{ at: buyer.firstHeardAt, won: buyer.fate === 'won' }]))),
    },
    ...(room && { room }),
    ...(away && { turnedAway: away }),
    ...(bots && { bots }),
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

export type Signals = Pick<DropMetrics, 'scheduleLagP99Ms' | 'requests'> & Partial<Pick<DropMetrics, 'polls' | 'room'>>

function lagProblems(lag: number, faultRun: boolean): string[] {
  const limit = faultRun ? faultLagLimitMs : lagLimitMs
  if (lag < limit) return []
  const over = `the generator's schedule lag was ${lag.toFixed(1)} ms at p99, at or over the ${String(limit)} ms limit`
  return [faultRun ? `${over} for a fault run` : over]
}

export function invalidity({ scheduleLagP99Ms: lag, requests, polls, room }: Signals, { faultRun }: { faultRun: boolean }): string[] {
  const refused = requests.rejected + (polls?.rejected ?? 0)
  const refusedInRoom = room?.requests.rejected ?? 0
  return [
    ...lagProblems(lag, faultRun),
    ...(refused === 0 ? [] : [`the API refused ${String(refused)} requests as malformed, unauthorized or not found, so the harness sent something wrong`]),
    ...(refusedInRoom === 0
      ? []
      : [`the room refused ${String(refusedInRoom)} of the humans' requests, a bad solution or ticket among them, so the harness sent something wrong`]),
  ]
}

interface PlacedPurchase {
  scheduledAt: number
  sentAt: number
  endedAt: number
  answered: RequestRecord | undefined
}

function placedPurchases(records: readonly RequestRecord[]): PlacedPurchase[] {
  const polls = pollsByRequest(records)
  return records.flatMap((record) => {
    if (record.type !== 'purchase') return []
    const answered = finalAnswerOf(record, polls)
    const queued = answerOf(record)
    const lastPoll = queued?.outcome === 'queued' ? polls.get(queued.requestId)?.at(-1) : undefined
    return [{ scheduledAt: record.scheduledAt, sentAt: record.sentAt, endedAt: (answered ?? lastPoll ?? record).endedAt, answered }]
  })
}

function phaseOf(purchases: readonly PlacedPurchase[]): Phase | null {
  if (purchases.length === 0) return null
  const answered = purchases.flatMap((purchase) => (purchase.answered ? [purchase.answered] : []))
  const shareOf = (matches: (record: RequestRecord) => boolean) => answered.filter(matches).length / purchases.length
  return {
    requests: { count: purchases.length, errorShare: shareOf(failed), busyShare: shareOf(busy), rejected: answered.filter(rejected).length },
    undecidedShare: (purchases.length - answered.length) / purchases.length,
    latency: summarize(purchases.flatMap(({ scheduledAt, answered: final }) => (final ? [final.endedAt - scheduledAt] : []))),
  }
}

function lagOf(scheduled: readonly Pick<RequestRecord, 'scheduledAt' | 'sentAt'>[]): number | null {
  return scheduled.length === 0 ? null : scheduleLagP99Ms(scheduled)
}

function scheduledSends(records: readonly RequestRecord[]): RequestRecord[] {
  return records.filter((record) => record.type === 'purchase' || inTheRoom(record))
}

export function phasesAround(everyRecord: readonly RequestRecord[], { startedAt, endedAt }: Timed): Phases {
  const purchases = placedPurchases(humansOf(everyRecord))
  const scheduled = scheduledSends(everyRecord)
  return {
    all: phaseOf(purchases),
    before: phaseOf(purchases.filter((purchase) => purchase.endedAt < startedAt)),
    during: phaseOf(purchases.filter((purchase) => purchase.scheduledAt < endedAt && purchase.endedAt >= startedAt)),
    after: phaseOf(purchases.filter((purchase) => purchase.scheduledAt >= endedAt)),
    scheduleLagP99Ms: {
      before: lagOf(scheduled.filter(({ sentAt }) => sentAt < startedAt)),
      during: lagOf(scheduled.filter(({ sentAt }) => sentAt >= startedAt && sentAt < endedAt)),
      after: lagOf(scheduled.filter(({ sentAt }) => sentAt >= endedAt)),
    },
  }
}
