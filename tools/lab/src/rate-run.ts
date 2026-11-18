import { fields } from '@szechuan/contracts'
import { balancerFrom } from '@szechuan/loadgen'
import { numberIn } from './json.ts'

export interface RateSummary {
  medianMs: number
  failures: number
  scheduleLagP99Ms: number
  queueWaitP99Ms: number
  markedOut: number
  healthChecks: number
}

export function keptEveryInstanceInTurn({ markedOut }: Pick<RateSummary, 'markedOut'>): boolean {
  return markedOut === 0
}

export interface RateRun extends RateSummary {
  records: [number, number][]
}

function summaryOf(parsed: unknown, origins: readonly string[]): RateSummary {
  const balancer = balancerFrom(fields(parsed)?.balancer)
  const missing = origins.find((origin) => !balancer.some((counts) => counts.origin === origin))
  if (missing !== undefined) throw new Error(`the generator printed no balancer's counts for ${missing}`)
  return {
    medianMs: numberIn(parsed, 'latencyFromDispatch', 'p50'),
    failures: numberIn(parsed, 'unanswered') + numberIn(parsed, 'notOk'),
    scheduleLagP99Ms: numberIn(parsed, 'scheduleLag', 'p99'),
    queueWaitP99Ms: numberIn(parsed, 'queueWait', 'p99'),
    markedOut: balancer.reduce((total, { markedOut }) => total + markedOut, 0),
    healthChecks: balancer.reduce((total, { checks }) => total + checks, 0),
  }
}

export function parseRateSummary(output: string, origins: readonly string[]): RateSummary {
  return summaryOf(JSON.parse(output), origins)
}

export function parseRateRun(output: string, origins: readonly string[]): RateRun {
  const parsed: unknown = JSON.parse(output)
  const records = fields(parsed)?.records
  if (!Array.isArray(records)) throw new Error('the generator printed no records')
  return {
    ...summaryOf(parsed, origins),
    records: records.map((record): [number, number] => [numberIn(record, '0'), numberIn(record, '1')]),
  }
}
