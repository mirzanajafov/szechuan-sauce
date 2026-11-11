import { describe, expect, it } from 'vitest'
import { openingMarginMs as labOpeningMarginMs } from '../../../tools/lab/src/slot-load.ts'
import { openingMarginMs } from '../src/config.ts'

describe('the opening margin', () => {
  it("is the same in the lab, which holds a redis run's slot load to it, as in the reconciler, which skips its compare after a load that early", () => {
    expect(labOpeningMarginMs).toBe(openingMarginMs)
  })
})
