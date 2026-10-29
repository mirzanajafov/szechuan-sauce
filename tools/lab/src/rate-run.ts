import { field, numberIn } from './json.ts'

export interface RateRun {
  medianMs: number
  failures: number
  scheduleLagP99Ms: number
  records: [number, number][]
}

export function parseRateRun(output: string): RateRun {
  const parsed: unknown = JSON.parse(output)
  const records = field(parsed, 'records')
  if (!Array.isArray(records)) throw new Error('the generator printed no records')
  return {
    medianMs: numberIn(parsed, 'latencyFromDispatch', 'p50'),
    failures: numberIn(parsed, 'unanswered') + numberIn(parsed, 'notOk'),
    scheduleLagP99Ms: numberIn(parsed, 'scheduleLag', 'p99'),
    records: records.map((record): [number, number] => [numberIn(record, '0'), numberIn(record, '1')]),
  }
}
