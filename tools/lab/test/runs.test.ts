import { describe, expect, it } from 'vitest'
import type { ClockStep } from '../src/samplers.ts'
import { asExpected, capacityPlan, dropPlan, explainedBySteps, problems, stepExplaining } from '../src/runs.ts'
import type { Verdict, Violation } from '@szechuan/invariants'
import { aVerdict } from './builders.ts'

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
    expect(problems({ stopped: [], verdict: aVerdict(false) }, saturated, [])).toEqual([])
    expect(asExpected(capacityPlan('update', 3200), aVerdict(false), [])).toBe(true)
    expect(problems({ stopped: [], verdict: aVerdict(false) }, { ...saturated, scheduleLagP99Ms: 25 }, [])).toHaveLength(1)
    expect(problems({ stopped: [], verdict: aVerdict(false) }, { ...saturated, requests: { ...saturated.requests, rejected: 1 } }, [])).toHaveLength(1)
    expect(problems({ stopped: ['szechuan-lab-api-1 exited'], verdict: aVerdict(false) }, saturated, [])).toHaveLength(1)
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

    expect(problems({ stopped: [], verdict }, fine, [])).toEqual([sparse])
    expect(problems({ stopped: [], verdict: aVerdict(false) }, fine, [])).toEqual([])
  })
})

describe('a violation between two clock readings and a step of the clock', () => {
  const fine = { scheduleLagP99Ms: 1, requests: { count: 100, errorShare: 0, busyShare: 0, rejected: 0 } }
  const startMs = 1_793_930_255_031
  const committedEarly: Violation = {
    invariant: 'schedule',
    message: 'reservation a committed before the start',
    clock: { atMicros: (startMs - 0.4) * 1000, byMicros: -400 },
  }
  const committedLate: Violation = {
    invariant: 'schedule',
    message: 'reservation b committed after the drop ended, plus the longest a purchase may take',
    clock: { atMicros: (startMs + 0.3) * 1000, byMicros: 300 },
  }
  const aStep = (from: number, byUs: number): ClockStep => ({ from, to: from + 10, byUs })

  it('is explained by a step in its direction, at least as large, within a reading of it', () => {
    expect(stepExplaining(committedEarly, [aStep(startMs - 15, -1600)])).toEqual(aStep(startMs - 15, -1600))
    expect(stepExplaining(committedLate, [aStep(startMs - 5, 2600)])).toEqual(aStep(startMs - 5, 2600))
  })

  it('is not explained by a step the other way, a smaller one, or one more than a reading away', () => {
    expect(stepExplaining(committedEarly, [aStep(startMs - 5, 1600)])).toBeUndefined()
    expect(stepExplaining(committedEarly, [aStep(startMs - 5, -300)])).toBeUndefined()
    expect(stepExplaining(committedEarly, [aStep(startMs - 25, -1600), aStep(startMs + 11, -1600)])).toBeUndefined()
  })

  it('makes the run unusable, so it is tried again, instead of passing it or sending the session back', () => {
    const verdict = { ...aVerdict(false), violations: [committedEarly] }
    const steps = [aStep(startMs - 5, -1600)]

    expect(asExpected(dropPlan('update', 2500, 1000), verdict, steps)).toBe(true)
    expect(problems({ stopped: [], verdict }, fine, steps)).toEqual([
      `schedule "reservation a committed before the start" coincides with a clock step of -1600 µs at ${new Date(startMs + 5).toISOString()}`,
    ])
    expect(asExpected(dropPlan('update', 2500, 1000), verdict, [])).toBe(false)
    expect(problems({ stopped: [], verdict }, fine, [])).toEqual([])
  })

  it('leaves a violation that compares no clock readings to the verdict, whatever the steps', () => {
    const verdict = aVerdict(true)

    expect(explainedBySteps(verdict, [aStep(startMs, -5000)])).toEqual([])
    expect(asExpected(dropPlan('update', 2500, 1000), verdict, [aStep(startMs, -5000)])).toBe(false)
  })
})
