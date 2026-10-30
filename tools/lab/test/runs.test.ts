import type { Verdict } from '@szechuan/invariants'
import { describe, expect, it } from 'vitest'
import { asExpected } from '../src/runs.ts'

function aVerdict(violated: boolean): Verdict {
  return {
    violations: violated ? [{ invariant: 'I1', message: 'unit 1,001 was held' }] : [],
    maxOversell: violated ? 1 : 0,
    oversellAtEnd: 0,
    unsold: 0,
    stuck: 0,
    longestOverdueMs: 0,
    soldOutAt: null,
    unknownOutcomes: 0,
    longestSlotOutMs: null,
  }
}

describe("a run's verdict", () => {
  it('is as expected when naive breaks the invariants, since a harness that sees no oversell there proves nothing', () => {
    expect(asExpected('naive', aVerdict(true))).toBe(true)
    expect(asExpected('naive', aVerdict(false))).toBe(false)
  })

  it('is as expected when every other approach passes the check', () => {
    expect(asExpected('update', aVerdict(false))).toBe(true)
    expect(asExpected('optimistic', aVerdict(true))).toBe(false)
  })
})
