import { describe, expect, it } from 'vitest'
import { explainedBySteps } from '../src/clock-steps.ts'
import { asExpected, capacityPlan, dropPlan, problems, reportedExplained, reportedTickFailures } from '../src/runs.ts'
import type { Verdict, Violation } from '@szechuan/invariants'
import { aClockRecord, aClockStep, aJudgedRun, aTickFailure, aVerdict, committedAfterTheEnd, committedBeforeTheStart, runStartMicros } from './builders.ts'

const fine = { scheduleLagP99Ms: 1, requests: { count: 100, errorShare: 0, busyShare: 0, rejected: 0 } }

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
    expect(problems({ stopped: [], verdict: aVerdict(false), wallClock: aClockRecord(), tickFailures: [] }, saturated)).toEqual([])
    expect(asExpected(capacityPlan('update', 3200), aJudgedRun(aVerdict(false)))).toBe(true)
    expect(
      problems({ stopped: [], verdict: aVerdict(false), wallClock: aClockRecord(), tickFailures: [] }, { ...saturated, scheduleLagP99Ms: 25 }),
    ).toHaveLength(1)
    expect(
      problems(
        { stopped: [], verdict: aVerdict(false), wallClock: aClockRecord(), tickFailures: [] },
        { ...saturated, requests: { ...saturated.requests, rejected: 1 } },
      ),
    ).toHaveLength(1)
    expect(problems({ stopped: ['szechuan-lab-api-1 exited'], verdict: aVerdict(false), wallClock: aClockRecord(), tickFailures: [] }, saturated)).toHaveLength(
      1,
    )
  })
})

describe("a run's verdict", () => {
  it("is as expected when naive at the lab's default pool of 20 oversells, since a harness that sees no oversell there proves nothing", () => {
    expect(asExpected(dropPlan('naive', 2500, 1000), aJudgedRun(aVerdict(true)))).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000), aJudgedRun(aVerdict(false)))).toBe(false)
  })

  it('takes any verdict from naive below the default pool, since whether it oversells there is the result', () => {
    expect(asExpected(dropPlan('naive', 2500, 1000, 1), aJudgedRun(aVerdict(false)))).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000, 4), aJudgedRun(aVerdict(true)))).toBe(true)
  })

  it("still wants naive at the default pool to oversell when its plan names it, so e1b-naive's 20 is the session's own control", () => {
    expect(asExpected(dropPlan('naive', 2500, 1000, 20), aJudgedRun(aVerdict(false)))).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000, 20), aJudgedRun(aVerdict(true)))).toBe(true)
  })

  it("lets naive break only what its race breaks, oversell and the counter's lost updates, so any other violation is a bug at any pool, and reads the oversell from maxOversell", () => {
    const breaking = (maxOversell: number, ...invariants: Violation['invariant'][]): Verdict => ({
      ...aVerdict(false),
      maxOversell,
      violations: invariants.map((invariant) => ({ invariant, message: `${invariant} broke` })),
    })
    expect(asExpected(dropPlan('naive', 2500, 1000), aJudgedRun(breaking(312, 'I1', 'I2')))).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000), aJudgedRun(breaking(0, 'I2')))).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000), aJudgedRun(breaking(312, 'I1', 'I4')))).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000, 1), aJudgedRun(breaking(0, 'I2')))).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000, 1), aJudgedRun(breaking(0, 'I3')))).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000, 4), aJudgedRun(breaking(12, 'I1', 'stream')))).toBe(false)
  })

  it('is as expected when every other approach passes the check, whatever its database connections', () => {
    expect(asExpected(dropPlan('update', 2500, 1000), aJudgedRun(aVerdict(false)))).toBe(true)
    expect(asExpected(dropPlan('optimistic', 2500, 1000), aJudgedRun(aVerdict(true)))).toBe(false)
    expect(asExpected(dropPlan('update', 2500, 1000, 4), aJudgedRun(aVerdict(true)))).toBe(false)
  })
})

describe('a run that cannot be used', () => {
  it('is one whose verdict says the slot samples were too sparse to judge by', () => {
    const sparse = 'the slot sampler went 450 ms without a sample, more than the one missed sample the release bound allows'
    const verdict = { ...aVerdict(false), longestSlotOutMs: 90, longestSlotSampleGapMs: 450, sparseSampling: sparse }

    expect(problems({ stopped: [], verdict, wallClock: aClockRecord(), tickFailures: [] }, fine)).toEqual([sparse])
    expect(problems({ stopped: [], verdict: aVerdict(false), wallClock: aClockRecord(), tickFailures: [] }, fine)).toEqual([])
  })
})

describe('a run whose violations coincide with steps of the clock', () => {
  const start = runStartMicros
  const committedEarly = committedBeforeTheStart(-400)
  const committedLate = committedAfterTheEnd(3000)

  it('is unusable, so it is tried again, instead of passing or sending the session back', () => {
    const verdict = { ...aVerdict(false), violations: [committedEarly] }
    const step = aClockStep(start, -1600)

    expect(asExpected(dropPlan('update', 2500, 1000), aJudgedRun(verdict, [step]))).toBe(true)
    expect(problems({ stopped: [], verdict, wallClock: aClockRecord([step]), tickFailures: [] }, fine)).toEqual([
      `a clock step of -1600 µs at ${new Date(step.to).toISOString()} explains 1 violation, the first schedule "reservation a committed before the start"`,
    ])
    expect(asExpected(dropPlan('update', 2500, 1000), aJudgedRun(verdict))).toBe(false)
    expect(problems({ stopped: [], verdict, wallClock: aClockRecord(), tickFailures: [] }, fine)).toEqual([])
  })

  it('names the steps that explain an overrun only together in one line', () => {
    const verdict = { ...aVerdict(false), violations: [committedLate] }
    const steps = [aClockStep(start - 5_000_000, 1500), aClockStep(start - 1_000_000, 1500)]
    const described = steps.map((step) => `1500 µs at ${new Date(step.to).toISOString()}`).join(' and ')

    expect(problems({ stopped: [], verdict, wallClock: aClockRecord(steps), tickFailures: [] }, fine)).toEqual([
      `clock steps of ${described} explain 1 violation, the first schedule "${committedLate.message}"`,
    ])
  })

  it('gives one line to a step that explains many violations, and keeps the first 20 of them with their count', () => {
    const many = Array.from({ length: 25 }, (_, index) => ({
      ...committedBeforeTheStart(-400 - index),
      message: `reservation ${String(index)} committed before the start`,
    }))
    const verdict = { ...aVerdict(false), violations: many }
    const step = aClockStep(start, -1600)

    expect(problems({ stopped: [], verdict, wallClock: aClockRecord([step]), tickFailures: [] }, fine)).toEqual([
      `a clock step of -1600 µs at ${new Date(step.to).toISOString()} explains 25 violations, the first schedule "reservation 0 committed before the start"`,
    ])
    expect(reportedExplained(explainedBySteps(verdict, [step]))).toEqual({
      explained: 25,
      firstExplained: many.slice(0, 20).map((violation) => ({ violation, steps: [step] })),
    })
  })

  it("stays a wrong verdict when a step explains the reconciler's bound but not the pop nobody gave back", () => {
    const returnedAt = 1_793_930_267_500
    const popNotGivenBack: Violation = {
      invariant: 'I2',
      message: 'slot 1 was popped and not given back for 12.0 s, longer than a purchase may take',
      clockCauses: [{ kind: 'overrun', atMicros: returnedAt * 1000, byMicros: 5_010_000, withinMs: 7000, resolutionUs: 1000 }],
    }
    const pastTheReconciler: Violation = {
      invariant: 'I2',
      message: "slot 1 was out of the set for 12.0 s, longer than the reconciler's bound",
      clockCauses: [{ kind: 'overrun', atMicros: returnedAt * 1000, byMicros: 10_000, withinMs: 12_000, resolutionUs: 1000 }],
    }
    const verdict = { ...aVerdict(false), violations: [popNotGivenBack, pastTheReconciler] }
    const step = aClockStep(returnedAt * 1000 - 3_000_000, 9000)

    expect(explainedBySteps(verdict, [step])).toEqual([{ violation: pastTheReconciler, steps: [step] }])
    expect(asExpected(dropPlan('redis', 2500, 1000), aJudgedRun(verdict, [step]))).toBe(false)
  })

  it('leaves a violation that compares no clock readings to the verdict, whatever the steps', () => {
    const verdict = aVerdict(true)
    const steps = [aClockStep(start, -5000)]

    expect(explainedBySteps(verdict, steps)).toEqual([])
    expect(asExpected(dropPlan('update', 2500, 1000), aJudgedRun(verdict, steps))).toBe(false)
  })
})

describe("a run's failed worker ticks", () => {
  const refused = aTickFailure('new row for relation "reservations" violates check constraint "reservations_expired_at_or_after_expiry"')
  const timedOut = aTickFailure('canceling statement due to statement timeout')

  it('make the verdict wrong for every approach, naive too, when the schema refused a write, since only code can trip a CHECK', () => {
    expect(asExpected(dropPlan('update', 2500, 1000), aJudgedRun(aVerdict(false), [], [refused]))).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000), aJudgedRun(aVerdict(true), [], [refused]))).toBe(false)
    expect(asExpected(dropPlan('update', 2500, 1000), aJudgedRun(aVerdict(false), [], [timedOut]))).toBe(true)
  })

  it('make the run unusable for any other failure, named with its worker and task, and leave a refused write to the verdict', () => {
    const run = { stopped: [], verdict: aVerdict(false), wallClock: aClockRecord(), tickFailures: [refused, timedOut] }

    expect(problems(run, fine)).toEqual(['szechuan-lab-worker-1 failed sweeping expired holds: canceling statement due to statement timeout'])
  })

  it('are reported with their count and the first 20', () => {
    const many = Array.from({ length: 25 }, (_, index) => aTickFailure(`failure ${String(index)}`))

    expect(reportedTickFailures(many)).toEqual({ tickFailures: 25, firstTickFailures: many.slice(0, 20) })
  })
})
