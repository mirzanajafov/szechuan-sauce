import { fields } from '@szechuan/loadgen'
import { numberIn } from './json.ts'

export interface RateSummary {
  medianMs: number
  failures: number
  scheduleLagP99Ms: number
  queueWaitP99Ms: number
}

export interface RateRun extends RateSummary {
  records: [number, number][]
}

function summaryOf(parsed: unknown): RateSummary {
  return {
    medianMs: numberIn(parsed, 'latencyFromDispatch', 'p50'),
    failures: numberIn(parsed, 'unanswered') + numberIn(parsed, 'notOk'),
    scheduleLagP99Ms: numberIn(parsed, 'scheduleLag', 'p99'),
    queueWaitP99Ms: numberIn(parsed, 'queueWait', 'p99'),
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
