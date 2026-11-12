import { describe, expect, it } from 'vitest'
import { parseRateRun, parseRateSummary } from '../src/rate-run.ts'

const summary = {
  latencyFromDispatch: { p50: 0.4 },
  scheduleLag: { p99: 3.5 },
  queueWait: { p99: 0.2 },
  unanswered: 1,
  notOk: 2,
  records: [
    [10, 12],
    [20, 25],
  ],
}
const output = JSON.stringify({
  ...summary,
  balancer: [
    { origin: 'http://10.77.0.21:3150', failures: 1, checks: 2, markedOut: 1 },
    { origin: 'http://10.77.0.22:3150', failures: 0, checks: 0, markedOut: 0 },
  ],
})

const origins = ['http://10.77.0.21:3150', 'http://10.77.0.22:3150']

describe("reading the generator's rate run", () => {
  it('takes the median, the failures, the p99 schedule lag, the p99 wait for a connection, and how often its balancer marked an instance out and asked for its health', () => {
    expect(parseRateSummary(output, origins)).toEqual({ medianMs: 0.4, failures: 3, scheduleLagP99Ms: 3.5, queueWaitP99Ms: 0.2, markedOut: 1, healthChecks: 2 })
  })

  it("refuses a run that printed no balancer's counts, or none for an instance it probed, so a step can't pass on counts that are missing", () => {
    expect(() => parseRateSummary(JSON.stringify(summary), origins)).toThrow("the generator printed no balancer's counts")
    expect(() => parseRateSummary(JSON.stringify({ ...summary, balancer: [] }), origins)).toThrow(
      "the generator printed no balancer's counts for http://10.77.0.21:3150",
    )
    expect(() => parseRateSummary(output, [...origins, 'http://10.77.0.23:3150'])).toThrow(
      "the generator printed no balancer's counts for http://10.77.0.23:3150",
    )
  })

  it('keeps every record when the caller needs them', () => {
    expect(parseRateRun(output, origins).records).toEqual([
      [10, 12],
      [20, 25],
    ])
  })
})
