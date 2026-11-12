import { balancerFrom, fields } from '@szechuan/loadgen'
import { numberIn } from './json.ts'

export interface RateSummary {
  medianMs: number
  failures: number
  scheduleLagP99Ms: number
  queueWaitP99Ms: number
  markedOut: number
  healthChecks: number
}

export function keptEveryInstanceInTurn({ markedOut, healthChecks }: Pick<RateSummary, 'markedOut' | 'healthChecks'>): boolean {
  return markedOut === 0 && healthChecks === 0
}

export interface RateRun extends RateSummary {
  records: [number, number][]
}

function summaryOf(parsed: unknown): RateSummary {
  const balancer = balancerFrom(fields(parsed)?.balancer)
  return {
    medianMs: numberIn(parsed, 'latencyFromDispatch', 'p50'),
    failures: numberIn(parsed, 'unanswered') + numberIn(parsed, 'notOk'),
    scheduleLagP99Ms: numberIn(parsed, 'scheduleLag', 'p99'),
    queueWaitP99Ms: numberIn(parsed, 'queueWait', 'p99'),
    markedOut: balancer.reduce((total, { markedOut }) => total + markedOut, 0),
    healthChecks: balancer.reduce((total, { checks }) => total + checks, 0),
  }
}

export function parseRateSummary(output: string): RateSummary {
  return summaryOf(JSON.parse(output))
}

export function parseRateRun(output: string): RateRun {
  const parsed: unknown = JSON.parse(output)
  const records = fields(parsed)?.records
  if (!Array.isArray(records)) throw new Error('the generator printed no records')
  return {
    ...summaryOf(parsed),
    records: records.map((record): [number, number] => [numberIn(record, '0'), numberIn(record, '1')]),
  }
}
