import type { Violation } from '@szechuan/invariants'
import { describe, expect, it } from 'vitest'
import { stepsExplaining } from '../src/clock-steps.ts'
import { clockRecord } from '../src/samplers.ts'
import { aClockReading } from './builders.ts'

describe("a run's clock record and the violations its steps explain", () => {
  it('keeps a back step whose readings end before the window opened, for a hold committed just before the start', () => {
    const start = 1_793_930_255_031
    const readings = [aClockReading(start - 9.9, 0), aClockReading(start - 1.4, -1_700_000), aClockReading(start + 20, -1_700_000)]
    const committedEarly: Violation = {
      invariant: 'schedule',
      message: 'reservation a committed before the start',
      clock: { kind: 'inversion', atMicros: start * 1000 - 300, byMicros: -300 },
    }
    const { steps } = clockRecord(readings, start, { at: start + 1000 }, 'stopped')

    expect(steps).toHaveLength(1)
    expect(stepsExplaining(committedEarly, steps)).toEqual(steps)
  })
})
