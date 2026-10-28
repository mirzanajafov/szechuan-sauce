import { now } from './clock.ts'
import type { Delivery, Exchange, ProxyLayer } from './proxy.ts'

export const requestTimeoutMs = 10_000

export type RequestType = 'purchase' | 'pay' | 'cancel' | 'probe'

export interface RequestRecord {
  buyer: number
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
}

export class Recorder {
  readonly records: RequestRecord[] = []
  private readonly proxy: ProxyLayer

  constructor(proxy: ProxyLayer) {
    this.proxy = proxy
  }

  async send(buyer: number, type: RequestType, key: string | null, exchange: Exchange, scheduledAt: number): Promise<RequestRecord> {
    const sentAt = now()
    const record: RequestRecord = {
      buyer,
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
    }
    this.records.push(record)
    const delivery = await this.proxy.send(exchange, scheduledAt + requestTimeoutMs, (late) => {
      record.late = { status: late.status, answer: late.body }
    })
    record.delivery = delivery.kind
    record.endedAt = delivery.endedAt
    if (delivery.kind !== 'dropped') record.leftQueueAt = delivery.leftQueueAt
    if (delivery.kind === 'answered') {
      record.status = delivery.status
      record.answer = delivery.body
    }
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

export function latencyFromSchedule(record: RequestRecord): number {
  return record.endedAt - record.scheduledAt
}
