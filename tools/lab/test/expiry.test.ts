import { describe, expect, it } from 'vitest'
import { sweepTimes } from '../src/expiry.ts'

const sweepAt = (at: string, wallMs: number) => ({ worker: 'szechuan-lab-worker-1', at: `2026-11-17T12:00:${at}Z`, released: 3, wallMs })

describe("the sweeper's time in a run", () => {
  it('summarizes the ticks that released holds: how long each took at p50 and p99, in all, and how many came a second', () => {
    const sweeps = [sweepAt('00.000', 2), sweepAt('00.050', 4), sweepAt('00.100', 3), sweepAt('00.150', 1), sweepAt('00.200', 10)]

    expect(sweepTimes(sweeps)).toEqual({ ticks: 5, p50Ms: 3, p99Ms: 10, totalMs: 20, ticksPerSecond: 20 })
  })

  it('has no rate with a single tick, and nothing at all with none', () => {
    expect(sweepTimes([sweepAt('00.000', 2)])).toMatchObject({ ticks: 1, totalMs: 2, ticksPerSecond: null })
    expect(sweepTimes([])).toMatchObject({ ticks: 0, totalMs: 0, ticksPerSecond: null })
  })
})
