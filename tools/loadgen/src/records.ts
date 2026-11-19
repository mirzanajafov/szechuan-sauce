import { fields, oneOf } from '@szechuan/contracts'
import { now } from './clock.ts'
import type { BalancerCounts, Delivery, Exchange, ProxyLayer } from './proxy.ts'

export const requestTimeoutMs = 10_000

export type RequestType = 'purchase' | 'poll' | 'pay' | 'cancel' | 'probe' | 'challenge' | 'join' | 'status' | 'signup'

const requestTypes: Record<RequestType, true> = {
  purchase: true,
  poll: true,
  pay: true,
  cancel: true,
  probe: true,
  challenge: true,
  join: true,
  status: true,
  signup: true,
}
const deliveries: Record<Delivery['kind'], true> = { answered: true, failed: true, dropped: true, timed_out: true }

export type Actor = 'human' | 'hammer' | 'swarm' | 'bypass'

const actors: Record<Actor, true> = { human: true, hammer: true, swarm: true, bypass: true }

export interface Client {
  actor: Actor
  address: string
  forge?: () => string
}

export interface Sender {
  buyer: number
  client: Client | null
}

export interface RequestRecord {
  buyer: number
  actor: Actor | null
  type: RequestType
  key: string | null
  scheduledAt: number
  sentAt: number
  leftQueueAt: number | null
  endedAt: number
  delivery: Delivery['kind']
  status: number | null
  answer: unknown
  late: { status: number; answer: unknown } | null
  requestId?: string
}

export class Recorder {
  readonly records: RequestRecord[] = []
  private readonly proxy: ProxyLayer
  private readonly onDone: ((record: RequestRecord) => void) | undefined

  constructor(proxy: ProxyLayer, onDone?: (record: RequestRecord) => void) {
    this.proxy = proxy
    this.onDone = onDone
  }

  async send(
    { buyer, client }: Sender,
    type: RequestType,
    key: string | null,
    exchange: Exchange,
    scheduledAt: number,
    requestId?: string,
  ): Promise<RequestRecord> {
    const sentAt = now()
    const record: RequestRecord = {
      buyer,
      actor: client?.actor ?? null,
      type,
      key,
      scheduledAt,
      sentAt,
      leftQueueAt: null,
      endedAt: sentAt,
      delivery: 'dropped',
      status: null,
      answer: null,
      late: null,
      ...(requestId !== undefined && { requestId }),
    }
    this.records.push(record)
    const forwarded = client ? { ...exchange, headers: forwardedFor(exchange.headers, client) } : exchange
    const delivery = await this.proxy.send(forwarded, scheduledAt + requestTimeoutMs, (late) => {
      record.late = { status: late.status, answer: late.body }
    })
    record.delivery = delivery.kind
    record.endedAt = delivery.endedAt
    if (delivery.kind !== 'dropped') record.leftQueueAt = delivery.leftQueueAt
    if (delivery.kind === 'answered') {
      record.status = delivery.status
      record.answer = delivery.body
    }
    this.onDone?.(record)
    return record
  }
}

export interface LatencySummary {
  count: number
  p50: number
  p99: number
  p999: number
  max: number
}

export function summarize(values: readonly number[]): LatencySummary {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (quantile: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)] ?? 0
  return { count: sorted.length, p50: at(0.5), p99: at(0.99), p999: at(0.999), max: sorted.at(-1) ?? 0 }
}

export function heardBody(record: RequestRecord): unknown {
  return record.delivery === 'answered' ? record.answer : record.late?.answer
}

export function scheduleLag(record: Pick<RequestRecord, 'scheduledAt' | 'sentAt'>): number {
  return record.sentAt - record.scheduledAt
}

export function latencyFromSchedule(record: RequestRecord): number {
  return record.endedAt - record.scheduledAt
}

export function queueWait(record: RequestRecord): number {
  return (record.leftQueueAt ?? record.endedAt) - record.sentAt
}

function lateFrom(value: unknown): RequestRecord['late'] | undefined {
  if (value === null) return null
  const late = fields(value)
  return late && typeof late.status === 'number' ? { status: late.status, answer: late.answer } : undefined
}

function forwardedFor(headers: Readonly<Record<string, string>>, { address, forge }: Client): Record<string, string> {
  return { ...headers, 'x-forwarded-for': [...(forge ? [forge()] : []), address].join(', ') }
}

function actorFrom(value: unknown): Actor | null | undefined {
  if (value === null) return null
  return oneOf(actors, value) ? value : undefined
}

function recordFrom(value: unknown): RequestRecord | undefined {
  const record = fields(value)
  if (!record) return undefined
  const actor = actorFrom(record.actor)
  const { buyer, type, key, scheduledAt, sentAt, leftQueueAt, endedAt, delivery, status, answer, requestId } = record
  const late = lateFrom(record.late)
  if (typeof buyer !== 'number' || !oneOf(requestTypes, type) || !oneOf(deliveries, delivery) || (key !== null && typeof key !== 'string')) return undefined
  if (typeof scheduledAt !== 'number' || typeof sentAt !== 'number' || typeof endedAt !== 'number') return undefined
  if ((leftQueueAt !== null && typeof leftQueueAt !== 'number') || (status !== null && typeof status !== 'number')) return undefined
  if (late === undefined || actor === undefined || (requestId !== undefined && typeof requestId !== 'string')) return undefined
  return { buyer, actor, type, key, scheduledAt, sentAt, leftQueueAt, endedAt, delivery, status, answer, late, ...(requestId !== undefined && { requestId }) }
}

export interface SignedUp {
  buyer: number
  accountId: string
}

export interface ShardOutput {
  records: RequestRecord[]
  balancer: BalancerCounts[]
  signedUp: SignedUp[]
}

function signedUpFrom(value: unknown): SignedUp[] {
  if (!Array.isArray(value)) throw new Error('the generator printed no sign-ups')
  return value.map((entry: unknown) => {
    const { buyer, accountId } = fields(entry) ?? {}
    if (typeof buyer !== 'number' || typeof accountId !== 'string') throw new Error(`a sign-up is malformed: ${JSON.stringify(entry)}`)
    return { buyer, accountId }
  })
}

function countsFrom(value: unknown): BalancerCounts | undefined {
  const counts = fields(value)
  if (!counts) return undefined
  const { origin, failures, checks, markedOut } = counts
  if (typeof origin !== 'string' || typeof failures !== 'number' || typeof checks !== 'number' || typeof markedOut !== 'number') return undefined
  return { origin, failures, checks, markedOut }
}

export function balancerFrom(value: unknown): BalancerCounts[] {
  if (!Array.isArray(value)) throw new Error("the generator printed no balancer's counts")
  return value.map((entry: unknown) => {
    const counts = countsFrom(entry)
    if (!counts) throw new Error(`the balancer's counts are malformed: ${JSON.stringify(entry)}`)
    return counts
  })
}

export function parseShardOutput(json: string): ShardOutput {
  const output = fields(JSON.parse(json))
  if (!output || !Array.isArray(output.records)) throw new Error('the generator printed no records')
  const records = output.records.map((value: unknown, index) => {
    const record = recordFrom(value)
    if (!record) throw new Error(`record ${String(index)} is malformed: ${JSON.stringify(value)}`)
    return record
  })
  return { records, balancer: balancerFrom(output.balancer), signedUp: signedUpFrom(output.signedUp) }
}
