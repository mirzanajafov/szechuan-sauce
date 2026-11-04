import { describe, expect, it } from 'vitest'
import { asExpected, dropPlan, problems } from '../src/runs.ts'
import type { Verdict, Violation } from '@szechuan/invariants'
import { aVerdict } from './builders.ts'

describe('a drop plan', () => {
  it("names its database connections only when it asks for some, so a plan at the lab's default pool keeps the shape of the committed ones", () => {
    expect(dropPlan('naive', 2500, 1000)).toEqual({ kind: 'drop', approach: 'naive', burst: 2500, stock: 1000 })
    expect(dropPlan('naive', 2500, 1000, 4)).toEqual({ kind: 'drop', approach: 'naive', burst: 2500, stock: 1000, databaseConnections: 4 })
  })
})

describe("a run's verdict", () => {
  it("is as expected when naive at the lab's default pool of 20 oversells, since a harness that sees no oversell there proves nothing", () => {
    expect(asExpected(dropPlan('naive', 2500, 1000), aVerdict(true))).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000), aVerdict(false))).toBe(false)
  })

  it('takes any verdict from naive below the default pool, since whether it oversells there is the result', () => {
    expect(asExpected(dropPlan('naive', 2500, 1000, 1), aVerdict(false))).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000, 4), aVerdict(true))).toBe(true)
  })

  it("still wants naive at the default pool to oversell when its plan names it, so e1b-naive's 20 is the session's own control", () => {
    expect(asExpected(dropPlan('naive', 2500, 1000, 20), aVerdict(false))).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000, 20), aVerdict(true))).toBe(true)
  })

  it("lets naive break only what its race breaks, oversell and the counter's lost updates, so any other violation is a bug at any pool, and reads the oversell from maxOversell", () => {
    const breaking = (maxOversell: number, ...invariants: Violation['invariant'][]): Verdict => ({
      ...aVerdict(false),
      maxOversell,
      violations: invariants.map((invariant) => ({ invariant, message: `${invariant} broke` })),
    })
    expect(asExpected(dropPlan('naive', 2500, 1000), breaking(312, 'I1', 'I2'))).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000), breaking(0, 'I2'))).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000), breaking(312, 'I1', 'I4'))).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000, 1), breaking(0, 'I2'))).toBe(true)
    expect(asExpected(dropPlan('naive', 2500, 1000, 1), breaking(0, 'I3'))).toBe(false)
    expect(asExpected(dropPlan('naive', 2500, 1000, 4), breaking(12, 'I1', 'stream'))).toBe(false)
  })

  it('is as expected when every other approach passes the check, whatever its database connections', () => {
    expect(asExpected(dropPlan('update', 2500, 1000), aVerdict(false))).toBe(true)
    expect(asExpected(dropPlan('optimistic', 2500, 1000), aVerdict(true))).toBe(false)
    expect(asExpected(dropPlan('update', 2500, 1000, 4), aVerdict(true))).toBe(false)
  })
})

describe('a run that cannot be used', () => {
  const fine = { scheduleLagP99Ms: 1, requests: { count: 100, errorShare: 0, busyShare: 0, rejected: 0 } }

  it('is one whose verdict says the slot samples were too sparse to judge by', () => {
    const sparse = 'the slot sampler went 450 ms without a sample, more than the one missed sample the release bound allows'
    const verdict = { ...aVerdict(false), longestSlotOutMs: 90, longestSlotSampleGapMs: 450, sparseSampling: sparse }

    expect(problems({ stopped: [], verdict }, fine)).toEqual([sparse])
    expect(problems({ stopped: [], verdict: aVerdict(false) }, fine)).toEqual([])
  })
})
