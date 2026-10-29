import { describe, expect, it } from 'vitest'
import { parseK6Run } from '../src/k6.ts'

describe("reading k6's summary", () => {
  it('takes the median, the p99, the failed requests and the arrivals k6 dropped for want of a VU', () => {
    expect(parseK6Run('{"med":1.4,"p99":3.2,"failed":0,"dropped":12}')).toEqual({ medianMs: 1.4, p99Ms: 3.2, failed: 0, dropped: 12 })
  })

  it('refuses a summary without the dropped arrivals instead of assuming none', () => {
    expect(() => parseK6Run('{"med":1.4,"p99":3.2,"failed":0}')).toThrow()
  })
})
