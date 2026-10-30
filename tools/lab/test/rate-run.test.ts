import { describe, expect, it } from 'vitest'
import { parseRateRun, parseRateSummary } from '../src/rate-run.ts'

const output = JSON.stringify({
  latencyFromDispatch: { p50: 0.4 },
  scheduleLag: { p99: 3.5 },
  queueWait: { p99: 0.2 },
  unanswered: 1,
  notOk: 2,
  records: [
    [10, 12],
    [20, 25],
  ],
})

describe("reading the generator's rate run", () => {
  it('takes the median, the failures, the p99 schedule lag and the p99 wait for a connection', () => {
    expect(parseRateSummary(output)).toEqual({ medianMs: 0.4, failures: 3, scheduleLagP99Ms: 3.5, queueWaitP99Ms: 0.2 })
  })

  it('keeps every record when the caller needs them', () => {
    expect(parseRateRun(output).records).toEqual([
      [10, 12],
      [20, 25],
    ])
  })
})
