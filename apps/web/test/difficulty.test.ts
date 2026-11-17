import { defaultDifficulty } from '@szechuan/pow'
import { describe, expect, it } from 'vitest'
import { difficultyOf } from '../src/app/pow/difficulty.ts'

describe("the /pow page's difficulty", () => {
  it('takes a whole number of bits from 1 to 28 from ?bits=, for tuning in E5, as the API allows', () => {
    expect(difficultyOf('1')).toBe(1)
    expect(difficultyOf('16')).toBe(16)
    expect(difficultyOf('28')).toBe(28)
  })

  it('falls back to the production difficulty for anything else', () => {
    for (const bits of [undefined, '', '0', '29', '32', '99', '08', '16.5', 'x', ['16', '17']]) expect(difficultyOf(bits)).toBe(defaultDifficulty)
  })
})
