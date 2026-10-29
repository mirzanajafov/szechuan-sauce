export interface RateRun {
  medianMs: number
  failures: number
  scheduleLagP99Ms: number
  records: [number, number][]
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && name in value ? Object.fromEntries(Object.entries(value))[name] : undefined
}

export function numberIn(value: unknown, ...path: string[]): number {
  const found = path.reduce(field, value)
  if (typeof found !== 'number') throw new Error(`no number at ${path.join('.')}`)
  return found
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
