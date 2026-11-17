import { describe, expect, it } from 'vitest'
import { SweepTally, sweptLine } from '../src/reservations/sweep-tally.ts'

describe("the sweeper's tally", () => {
  it('closes a window on the first tick a second after it opened, with every tick it saw and what they released, then opens the next', () => {
    const tally = new SweepTally(0)

    expect(tally.tick(0.5, 0, 50)).toBeUndefined()
    expect(tally.tick(2.25, 3, 500)).toBeUndefined()
    expect(tally.tick(0.4, 0, 1004)).toEqual({ spanMs: 1004, released: 3, tickMs: [0.5, 2.25, 0.4] })
    expect(tally.tick(0.6, 1, 1500)).toBeUndefined()
    expect(tally.tick(0.7, 0, 2010)).toEqual({ spanMs: 1006, released: 1, tickMs: [0.6, 0.7] })
  })

  it("says in one line what the window released, its ticks, its span, the time they kept the worker busy and each one's time", () => {
    expect(sweptLine({ spanMs: 1004.4, released: 3, tickMs: [0.5, 2.25, 0.4] })).toBe(
      'swept 3 expired holds in 3 ticks over 1004 ms, busy 3.15 ms: 0.50 2.25 0.40',
    )
  })
})
