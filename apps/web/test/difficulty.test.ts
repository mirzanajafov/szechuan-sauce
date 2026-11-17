import { defaultDifficulty, hardestDifficulty } from '@szechuan/pow'
import { describe, expect, it } from 'vitest'
import { countOf, difficultyOf } from '../src/app/pow/difficulty.ts'

describe("the /pow page's parameters", () => {
  it('takes a whole number of bits from 1 to the hardest the API allows from ?bits=, for tuning in E5', () => {
    expect(difficultyOf('1')).toBe(1)
    expect(difficultyOf('16')).toBe(16)
    expect(difficultyOf(String(hardestDifficulty))).toBe(hardestDifficulty)
  })

  it('falls back to the production difficulty for anything else', () => {
    for (const bits of [undefined, '', '0', String(hardestDifficulty + 1), '99', '16.5', 'x', '-4', ['16', '17']])
      expect(difficultyOf(bits)).toBe(defaultDifficulty)
  })

  it('solves 20 challenges unless ?n= asks for 1 to 500, so E5 can run enough for a real 99th percentile', () => {
    expect(countOf(undefined)).toBe(20)
    expect(countOf('100')).toBe(100)
    expect(countOf('500')).toBe(500)
    for (const n of ['0', '501', '2.5', 'x', ['100', '200']]) expect(countOf(n)).toBe(20)
  })
})
