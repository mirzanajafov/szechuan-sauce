import { describe, expect, it } from 'vitest'
import { type ClockStep, explainedBySteps, stepsExplaining } from '../src/clock-steps.ts'
import { asExpected, capacityPlan, dropPlan, problems } from '../src/runs.ts'
import type { Verdict, Violation } from '@szechuan/invariants'
import { aClockRecord, aVerdict } from './builders.ts'

describe('a drop plan', () => {
  it("names its database connections only when it asks for some, so a plan at the lab's default pool keeps the shape of the committed ones", () => {
    expect(dropPlan('naive', 2500, 1000)).toEqual({ kind: 'drop', approach: 'naive', burst: 2500, stock: 1000 })
    expect(dropPlan('naive', 2500, 1000, 4)).toEqual({ kind: 'drop', approach: 'naive', burst: 2500, stock: 1000, databaseConnections: 4 })
  })
})

describe('a capacity plan', () => {
  it('names its database connections only when it asks for some, as a drop plan does', () => {
    expect(capacityPlan('update', 800)).toEqual({ kind: 'capacity', approach: 'update', rate: 800 })
    expect(capacityPlan('update', 800, 64)).toEqual({ kind: 'capacity', approach: 'update', rate: 800, databaseConnections: 64 })
  })
})

describe('a saturated capacity cell', () => {
  it('is used, since timeouts and errors past the plateau are its result, and only the generator, the API refusing requests or a stopped container make it unusable', () => {
    const saturated = { scheduleLagP99Ms: 13.2, requests: { count: 207_000, errorShare: 0.979, busyShare: 0, rejected: 0 } }
    expect(problems({ stopped: [], verdict: aVerdict(false), wallClock: aClockRecord() }, saturated)).toEqual([])
    expect(asExpected(capacityPlan('update', 3200), aVerdict(false), [])).toBe(true)
    expect(problems({ stopped: [], verdict: aVerdict(false), wallClock: aClockRecord() }, { ...saturated, scheduleLagP99Ms: 25 })).toHaveLength(1)
    expect(
      problems({ stopped: [], verdict: aVerdict(false), wallClock: aClockRecord() }, { ...saturated, requests: { ...saturated.requests, rejected: 1 } }),
    ).toHaveLength(1)
    expect(problems({ stopped: ['szechuan-lab-api-1 exited'], verdict: aVerdict(false), wallClock: aClockRecord() }, saturated)).toHaveLength(1)
  })
})

describe("a run's verdict", () => {
  it("is as expected when naive at the lab's default pool of 20 oversells, since a harness that sees no oversell there proves nothing", () => {
    expect(asExpected(dropPlan('naive', 2500, 1000), aVerdict(true), [])).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000), aVerdict(false), [])).toBe(false)
  })

  it('takes any verdict from naive below the default pool, since whether it oversells there is the result', () => {
    expect(asExpected(dropPlan('naive', 2500, 1000, 1), aVerdict(false), [])).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000, 4), aVerdict(true), [])).toBe(true)
  })

  it("still wants naive at the default pool to oversell when its plan names it, so e1b-naive's 20 is the session's own control", () => {
    expect(asExpected(dropPlan('naive', 2500, 1000, 20), aVerdict(false), [])).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000, 20), aVerdict(true), [])).toBe(true)
  })

  it("lets naive break only what its race breaks, oversell and the counter's lost updates, so any other violation is a bug at any pool, and reads the oversell from maxOversell", () => {
    const breaking = (maxOversell: number, ...invariants: Violation['invariant'][]): Verdict => ({
      ...aVerdict(false),
      maxOversell,
      violations: invariants.map((invariant) => ({ invariant, message: `${invariant} broke` })),
    })
    expect(asExpected(dropPlan('naive', 2500, 1000), breaking(312, 'I1', 'I2'), [])).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000), breaking(0, 'I2'), [])).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000), breaking(312, 'I1', 'I4'), [])).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000, 1), breaking(0, 'I2'), [])).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000, 1), breaking(0, 'I3'), [])).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000, 4), breaking(12, 'I1', 'stream'), [])).toBe(false)
  })

  it('is as expected when every other approach passes the check, whatever its database connections', () => {
    expect(asExpected(dropPlan('update', 2500, 1000), aVerdict(false), [])).toBe(true)
    expect(asExpected(dropPlan('optimistic', 2500, 1000), aVerdict(true), [])).toBe(false)
    expect(asExpected(dropPlan('update', 2500, 1000, 4), aVerdict(true), [])).toBe(false)
  })
})

describe('a run that cannot be used', () => {
  const fine = { scheduleLagP99Ms: 1, requests: { count: 100, errorShare: 0, busyShare: 0, rejected: 0 } }

  it('is one whose verdict says the slot samples were too sparse to judge by', () => {
    const sparse = 'the slot sampler went 450 ms without a sample, more than the one missed sample the release bound allows'
    const verdict = { ...aVerdict(false), longestSlotOutMs: 90, longestSlotSampleGapMs: 450, sparseSampling: sparse }

    expect(problems({ stopped: [], verdict, wallClock: aClockRecord() }, fine)).toEqual([sparse])
    expect(problems({ stopped: [], verdict: aVerdict(false), wallClock: aClockRecord() }, fine)).toEqual([])
  })
})

describe('a violation between two clock readings and a step of the clock', () => {
  const fine = { scheduleLagP99Ms: 1, requests: { count: 100, errorShare: 0, busyShare: 0, rejected: 0 } }
  const start = 1_793_930_255_031_000
  const readingGapUs = 10_200
  const thresholdUs = 12
  const stepFrom = (fromMicros: number, byUs: number): ClockStep => ({
    from: fromMicros / 1000,
    to: (fromMicros + readingGapUs + byUs) / 1000,
    byUs,
    thresholdUs,
  })
  const stepTo = (toMicros: number, byUs: number): ClockStep => stepFrom(toMicros - readingGapUs - byUs, byUs)
  const committedEarly = (byMicros: number): Violation => ({
    invariant: 'schedule',
    message: 'reservation a committed before the start',
    clock: { kind: 'inversion', atMicros: start + byMicros, byMicros },
  })

  it('is explained by a step in its direction whose readings lie within the step, less the inversion, of the two stamps', () => {
    const early = committedEarly(-400)

    expect(stepsExplaining(early, [stepFrom(start + 1212, -1600)])).toEqual([stepFrom(start + 1212, -1600)])
    expect(stepsExplaining(early, [stepTo(start - 1612, -1600)])).toEqual([stepTo(start - 1612, -1600)])
  })

  it("is not explained by a step whose readings are a microsecond further, on either side, than the step's threshold allows", () => {
    const early = committedEarly(-400)

    expect(stepsExplaining(early, [stepFrom(start + 1213, -1600)])).toEqual([])
    expect(stepsExplaining(early, [stepTo(start - 1613, -1600)])).toEqual([])
  })

  it('is not explained by a step smaller than the inversion, even where its readings would pass both checks', () => {
    expect(stepsExplaining(committedEarly(-1712), [stepFrom(start - 5000, -1700)])).toEqual([stepFrom(start - 5000, -1700)])
    expect(stepsExplaining(committedEarly(-1713), [stepFrom(start - 5000, -1700)])).toEqual([])
    expect(stepsExplaining(committedEarly(-5000), [stepFrom(start - 5000, -1700)])).toEqual([])
  })

  it('is not explained by a step the other way, or by one whose readings ended before any admission at the start could have been read', () => {
    expect(stepsExplaining(committedEarly(-400), [stepFrom(start, 1600)])).toEqual([])
    expect(stepsExplaining(committedEarly(-400), [stepTo(start - 5000, -1600)])).toEqual([])
  })

  it('is explained by a step far larger than the gap between readings, with readings further from the stamps than one reading', () => {
    const decidedEarly: Violation = {
      invariant: 'I4',
      message: 'request 7 was decided before it was created',
      clock: { kind: 'inversion', atMicros: start + 978_500, byMicros: -1500 },
    }
    const step: ClockStep = { from: (start + 995_000) / 1000, to: (start + 982_500) / 1000, byUs: -22_500, thresholdUs }

    expect(stepsExplaining(decidedEarly, [step])).toEqual([step])
  })

  it('makes the run unusable, so it is tried again, instead of passing it or sending the session back', () => {
    const verdict = { ...aVerdict(false), violations: [committedEarly(-400)] }
    const steps = [stepFrom(start, -1600)]

    expect(asExpected(dropPlan('update', 2500, 1000), verdict, steps)).toBe(true)
    expect(problems({ stopped: [], verdict, wallClock: aClockRecord(steps) }, fine)).toEqual([
      `schedule "reservation a committed before the start" coincides with a clock step of -1600 µs at ${new Date((start + 8600) / 1000).toISOString()}`,
    ])
    expect(asExpected(dropPlan('update', 2500, 1000), verdict, [])).toBe(false)
    expect(problems({ stopped: [], verdict, wallClock: aClockRecord() }, fine)).toEqual([])
  })

  it('leaves a violation that compares no clock readings to the verdict, whatever the steps', () => {
    const verdict = aVerdict(true)
    const steps = [stepFrom(start, -5000)]

    expect(explainedBySteps(verdict, steps)).toEqual([])
    expect(asExpected(dropPlan('update', 2500, 1000), verdict, steps)).toBe(false)
  })
})

describe('a commit after the end, plus the longest a purchase may take, and forward steps of the clock', () => {
  const fine = { scheduleLagP99Ms: 1, requests: { count: 100, errorShare: 0, busyShare: 0, rejected: 0 } }
  const committedAt = 1_793_930_382_031_000
  const thresholdUs = 12
  const committedLate = (byMicros: number): Violation => ({
    invariant: 'schedule',
    message: 'reservation b committed after the drop ended, plus the longest a purchase may take',
    clock: { kind: 'overrun', atMicros: committedAt, byMicros, withinMs: 7000 },
  })
  const aStep = (fromMicros: number, toMicros: number, byUs: number): ClockStep => ({ from: fromMicros / 1000, to: toMicros / 1000, byUs, thresholdUs })

  it("is explained by a forward step at least the overrun's size, less the step's threshold", () => {
    const step = aStep(committedAt - 3_000_000, committedAt - 2_987_200, 2600)

    expect(stepsExplaining(committedLate(2612), [step])).toEqual([step])
    expect(stepsExplaining(committedLate(2613), [step])).toEqual([])
  })

  it('counts a step whose readings lie between the commit and the longest a purchase may take before it, and not one a microsecond outside', () => {
    const atCommit = aStep(committedAt, committedAt + 12_800, 2600)
    const atLongest = aStep(committedAt - 7_012_800, committedAt - 7_000_000, 2600)

    expect(stepsExplaining(committedLate(2000), [atCommit])).toEqual([atCommit])
    expect(stepsExplaining(committedLate(2000), [atLongest])).toEqual([atLongest])
    expect(stepsExplaining(committedLate(2000), [aStep(committedAt + 1, committedAt + 12_801, 2600)])).toEqual([])
    expect(stepsExplaining(committedLate(2000), [aStep(committedAt - 7_012_801, committedAt - 7_000_001, 2600)])).toEqual([])
  })

  it('adds up forward steps, reaching further back by the size of the later ones, and leaves out back steps', () => {
    const later = aStep(committedAt - 1_011_700, committedAt - 1_000_000, 1500)
    const earlier = aStep(committedAt - 7_013_212, committedAt - 7_001_512, 1500)
    const back = aStep(committedAt - 2_000_000, committedAt - 2_015_000, -5000)
    const verdict = { ...aVerdict(false), violations: [committedLate(3000)] }

    expect(stepsExplaining(committedLate(3000), [earlier, back, later])).toEqual([earlier, later])
    expect(stepsExplaining(committedLate(3000), [aStep(committedAt - 7_013_213, committedAt - 7_001_513, 1500), later])).toEqual([])
    expect(stepsExplaining(committedLate(3000), [back])).toEqual([])
    expect(problems({ stopped: [], verdict, wallClock: aClockRecord([earlier, later]) }, fine)).toEqual([
      `schedule "reservation b committed after the drop ended, plus the longest a purchase may take" coincides with a clock step of 1500 µs at ${new Date((committedAt - 7_001_512) / 1000).toISOString()} and a clock step of 1500 µs at ${new Date((committedAt - 1_000_000) / 1000).toISOString()}`,
    ])
  })
})
