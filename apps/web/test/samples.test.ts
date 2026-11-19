import { subPuzzles } from '@szechuan/pow'
import { describe, expect, it } from 'vitest'
import { samplesText } from '../src/app/pow/samples.ts'

describe("the /pow page's samples", () => {
  it('hand over the device, the work and every solve as time and hashes, one solve a line, so a phone run is copied rather than read off a screen', () => {
    expect(samplesText('Pixel 7, 8 cores', 14, [{ ms: 812.04, hashes: 131_072 }, { ms: 1500, hashes: 262_144 }])).toBe(
      ['Pixel 7, 8 cores', `14 bits, 2 challenges of ${String(subPuzzles)} sub-puzzles`, 'ms,hashes', '812.0,131072', '1500.0,262144'].join('\n'),
    )
  })
})
