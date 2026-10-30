import { describe, expect, it } from 'vitest'
import { asExpected } from '../src/runs.ts'
import { aVerdict } from './builders.ts'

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
