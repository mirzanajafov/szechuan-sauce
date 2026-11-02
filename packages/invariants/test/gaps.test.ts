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
})
