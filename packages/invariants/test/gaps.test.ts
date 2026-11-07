import { describe, expect, it } from 'vitest'
import { longestGap } from '../src/gaps.ts'

describe('the longest gap in a series of readings', () => {
  it('counts from the start of the window to its end', () => {
    expect(longestGap([105, 110, 115], 100, 120)).toBe(5)
    expect(longestGap([105, 110], 100, 140)).toBe(30)
    expect(longestGap([90], 100, 140)).toBe(40)
  })

  it("reads the times in order whatever order they came in, so a clock that stepped back can't make a gap up", () => {
    expect(longestGap([130, 105, 110], 100, 140)).toBe(20)
  })

  it("measures a window of 200,000 readings, a hung run's worth at 100 a second", () => {
    const times = Array.from({ length: 200_000 }, (_, index) => index * 10)

    expect(longestGap(times, 0, 2_000_050)).toBe(60)
  })
})
