import type { ClockCause, Violation } from '@szechuan/invariants'
import { describe, expect, it } from 'vitest'
import { clockSteps, stepsExplaining } from '../src/clock-steps.ts'
import { clockRecord } from '../src/samplers.ts'
import {
  aClockReading,
  aClockStep,
  clockReadingGapUs,
  commitResolutionUs,
  committedAfterTheEnd,
  committedBeforeTheStart,
  runStartMicros,
  stepThresholdUs,
} from './builders.ts'

const stepTo = (toMicros: number, byUs: number) => aClockStep(toMicros - clockReadingGapUs - byUs, byUs)

describe('steps of the clock', () => {
  it('finds a step of the wall clock against the monotonic clock, back or forward, with its size, the readings it fell between and the smallest change they could see', () => {
    const readings = [aClockReading(0, 0), aClockReading(10, 1000), aClockReading(20, -241_000), aClockReading(30, -240_000), aClockReading(40, 60_000)]

    expect(clockSteps(readings)).toEqual([
      { from: 10, to: 20, byUs: -242, thresholdUs: 10.2 },
      { from: 30, to: 40, byUs: 300, thresholdUs: 10.2 },
    ])
  })

  it("allows a change of 10 µs plus half of the two reads' times for the reads' own jitter, and takes anything larger for a step", () => {
    expect(clockSteps([aClockReading(0, 0, 30_000), aClockReading(10, 39_800, 30_000)])).toEqual([])
    expect(clockSteps([aClockReading(0, 0, 30_000), aClockReading(10, 40_200, 30_000)])).toEqual([{ from: 0, to: 10, byUs: 40.2, thresholdUs: 40 }])
  })
})

describe('a violation between two clock readings and a step of the clock', () => {
  const start = runStartMicros
  const committedEarly = committedBeforeTheStart
  const slackUs = 1600 + stepThresholdUs + commitResolutionUs - 400

  it('is explained by a step back whose readings lie within the step, less the inversion, of the two stamps, up to the edge on either side', () => {
    expect(stepsExplaining(committedEarly(-400), [aClockStep(start + slackUs, -1600)])).toEqual([aClockStep(start + slackUs, -1600)])
    expect(stepsExplaining(committedEarly(-400), [stepTo(start - 400 - slackUs, -1600)])).toEqual([stepTo(start - 400 - slackUs, -1600)])
  })

  it("is not explained by a step whose readings are a microsecond further, on either side, than the step's threshold allows", () => {
    expect(stepsExplaining(committedEarly(-400), [aClockStep(start + slackUs + 1, -1600)])).toEqual([])
    expect(stepsExplaining(committedEarly(-400), [stepTo(start - 400 - slackUs - 1, -1600)])).toEqual([])
  })

  it("is explained by a step as large as the inversion less its threshold and its stamps' resolution, and not by any smaller step, even where its readings pass both checks", () => {
    const step = aClockStep(start - 5000, -1700)

    expect(stepsExplaining(committedEarly(-1700 - stepThresholdUs - commitResolutionUs), [step])).toEqual([step])
    expect(stepsExplaining(committedEarly(-1700 - stepThresholdUs - commitResolutionUs - 1), [step])).toEqual([])
    expect(stepsExplaining(committedEarly(-5000), [step])).toEqual([])
  })

  it('is not explained by a step forward, or by one whose readings ended before any admission at the start could have been read', () => {
    expect(stepsExplaining(committedEarly(-400), [aClockStep(start, 1600)])).toEqual([])
    expect(stepsExplaining(committedEarly(-400), [stepTo(start - 5000, -1600)])).toEqual([])
  })

  it('is explained by a step far larger than the gap between readings, with readings further from the stamps than one reading', () => {
    const decidedEarly: Violation = {
      invariant: 'I4',
      message: 'request 7 was decided before it was created',
      clockCauses: [{ kind: 'inversion', atMicros: start + 978_500, byMicros: -1500, resolutionUs: commitResolutionUs }],
    }
    const step = aClockStep(start + 995_000, -22_500, 10_000)

    expect(stepsExplaining(decidedEarly, [step])).toEqual([step])
  })

  it('is explained when any one of its causes is, and by the steps of that cause', () => {
    const step = aClockStep(start, -1600)
    const tooFarBack: ClockCause = { kind: 'inversion', atMicros: start - 50_000, byMicros: -50_000, resolutionUs: commitResolutionUs }
    const justBefore: ClockCause = { kind: 'inversion', atMicros: start - 400, byMicros: -400, resolutionUs: commitResolutionUs }

    expect(stepsExplaining({ ...committedEarly(-400), clockCauses: [tooFarBack, justBefore] }, [step])).toEqual([step])
    expect(stepsExplaining({ ...committedEarly(-400), clockCauses: [justBefore, tooFarBack] }, [step])).toEqual([step])
    expect(stepsExplaining({ ...committedEarly(-400), clockCauses: [tooFarBack] }, [step])).toEqual([])
  })

  it('takes the steps of the first cause that is explained when two are, each by a different step', () => {
    const early = aClockStep(start - 30_000_000, -1600)
    const late = aClockStep(start, -1600)
    const atEarly: ClockCause = { kind: 'inversion', atMicros: start - 30_000_400, byMicros: -400, resolutionUs: commitResolutionUs }
    const atLate: ClockCause = { kind: 'inversion', atMicros: start - 400, byMicros: -400, resolutionUs: commitResolutionUs }

    expect(stepsExplaining({ ...committedEarly(-400), clockCauses: [atLate, atEarly] }, [early, late])).toEqual([late])
    expect(stepsExplaining({ ...committedEarly(-400), clockCauses: [atEarly, atLate] }, [early, late])).toEqual([early])
  })

  it("is explained by a step back from a run's record whose readings end before the window opened", () => {
    const startMs = start / 1000
    const readings = [aClockReading(startMs - 9.9, 0), aClockReading(startMs - 1.4, -1_700_000), aClockReading(startMs + 20, -1_700_000)]
    const { steps } = clockRecord(readings, startMs, { at: startMs + 1000 }, 'stopped')

    expect(steps).toHaveLength(1)
    expect(stepsExplaining(committedEarly(-300), steps)).toEqual(steps)
  })
})

describe('a commit after the end, plus the longest a purchase may take, and forward steps of the clock', () => {
  const committedAt = runStartMicros
  const committedLate = (byMicros: number) => committedAfterTheEnd(byMicros, committedAt)
  const edgeUs = commitResolutionUs

  it("is explained by a forward step at least the overrun's size, less the step's threshold and the stamps' resolution", () => {
    const step = aClockStep(committedAt - 3_000_000, 2600)

    expect(stepsExplaining(committedLate(2600 + stepThresholdUs + edgeUs), [step])).toEqual([step])
    expect(stepsExplaining(committedLate(2600 + stepThresholdUs + edgeUs + 1), [step])).toEqual([])
  })

  it('counts a step whose readings lie between the commit and the longest a purchase may take before it, and not one a microsecond outside', () => {
    const atCommit = aClockStep(committedAt + edgeUs, 2600)
    const atLongest = stepTo(committedAt - 7_000_000 - edgeUs, 2600)

    expect(stepsExplaining(committedLate(2000), [atCommit])).toEqual([atCommit])
    expect(stepsExplaining(committedLate(2000), [atLongest])).toEqual([atLongest])
    expect(stepsExplaining(committedLate(2000), [aClockStep(committedAt + edgeUs + 1, 2600)])).toEqual([])
    expect(stepsExplaining(committedLate(2000), [stepTo(committedAt - 7_000_000 - edgeUs - 1, 2600)])).toEqual([])
  })

  it('adds up forward steps, reaching further back by the size of the later ones, and leaves out back steps', () => {
    const later = stepTo(committedAt - 1_000_000, 1500)
    const reachUs = 1500 + stepThresholdUs
    const earlier = stepTo(committedAt - 7_000_000 - reachUs - edgeUs, 1500)
    const back = aClockStep(committedAt - 2_000_000, -5000)

    expect(stepsExplaining(committedLate(3000), [earlier, back, later])).toEqual([earlier, later])
    expect(stepsExplaining(committedLate(3000), [stepTo(committedAt - 7_000_000 - reachUs - edgeUs - 1, 1500), later])).toEqual([])
    expect(stepsExplaining(committedLate(3000), [back])).toEqual([])
  })
})

describe("a slot's whole-millisecond stamps and the steps that explain them", () => {
  const t0 = 1_793_930_255_000

  it("is explained by a step back whose before-reading falls inside the floored release's millisecond", () => {
    const releasedEarly: Violation = {
      invariant: 'I2',
      message: 'slot 1 was still out of the set two samples after its release',
      clockCauses: [{ kind: 'inversion', atMicros: (t0 + 98) * 1000, byMicros: -2000, resolutionUs: 1000 }],
    }
    const slackUs = 1700 + stepThresholdUs + 1000 - 2000

    expect(stepsExplaining(releasedEarly, [aClockStep((t0 + 100) * 1000 + slackUs, -1700)])).toHaveLength(1)
    expect(stepsExplaining(releasedEarly, [aClockStep((t0 + 100) * 1000 + slackUs + 1, -1700)])).toEqual([])
  })

  it("is not explained, as a pop nobody gave back, by a step that would explain the reconciler's bound it came back at", () => {
    const returnedAt = t0 + 12_500
    const poppedTooLong: Violation = {
      invariant: 'I2',
      message: 'slot 1 was popped and not given back for 12.0 s, longer than a purchase may take',
      clockCauses: [{ kind: 'overrun', atMicros: returnedAt * 1000, byMicros: 5_010_000, withinMs: 7000, resolutionUs: 1000 }],
    }
    const pastTheReconciler: Violation = {
      ...poppedTooLong,
      clockCauses: [{ kind: 'overrun', atMicros: returnedAt * 1000, byMicros: 10_000, withinMs: 12_000, resolutionUs: 1000 }],
    }
    const step = aClockStep(returnedAt * 1000 - 3_000_000, 9000)

    expect(stepsExplaining(pastTheReconciler, [step])).toEqual([step])
    expect(stepsExplaining(poppedTooLong, [step])).toEqual([])
  })

  it("is explained by a forward step whose before-reading falls inside the floored give-back's millisecond, up to its edge", () => {
    const reclaimed = t0 + 7501
    const poppedTooLong: Violation = {
      invariant: 'I2',
      message: 'slot 1 was popped and not given back for 7.0 s, longer than a purchase may take',
      clockCauses: [{ kind: 'overrun', atMicros: reclaimed * 1000, byMicros: 1000, withinMs: 7000, resolutionUs: 1000 }],
    }

    expect(stepsExplaining(poppedTooLong, [aClockStep(reclaimed * 1000 + 1000, 600)])).toHaveLength(1)
    expect(stepsExplaining(poppedTooLong, [aClockStep(reclaimed * 1000 + 1001, 600)])).toEqual([])
  })
})
