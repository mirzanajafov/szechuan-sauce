import { describe, expect, it } from 'vitest'
import { summarize } from '../src/records.ts'

describe('latency summaries', () => {
  it('takes each percentile as the nearest rank of the sorted values, whatever order they came in', () => {
    const values = Array.from({ length: 1000 }, (_, index) => 1000 - index)

    expect(summarize(values)).toEqual({ count: 1000, p50: 500, p99: 990, p999: 999, max: 1000 })
  })

  it('reads a single value as every percentile and an empty run as zeros', () => {
    expect(summarize([7])).toEqual({ count: 1, p50: 7, p99: 7, p999: 7, max: 7 })
    expect(summarize([])).toEqual({ count: 0, p50: 0, p99: 0, p999: 0, max: 0 })
  })
})
