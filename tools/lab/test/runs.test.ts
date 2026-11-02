import { describe, expect, it } from 'vitest'
import { asExpected, problems } from '../src/runs.ts'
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

describe('a run that cannot be used', () => {
  const fine = { scheduleLagP99Ms: 1, requests: { count: 100, errorShare: 0, busyShare: 0, rejected: 0 } }

  it('is one whose slot sampler missed more than one sample', () => {
    const verdict = { ...aVerdict(false), longestSlotOutMs: 90, longestSlotSampleGapMs: 450 }

    expect(problems({ stopped: [], verdict }, fine)).toEqual(['the slot sampler went 450 ms without a sample, and the release bound needs one every 200 ms'])
    expect(problems({ stopped: [], verdict: { ...verdict, longestSlotSampleGapMs: 104 } }, fine)).toEqual([])
  })
})
