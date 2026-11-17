import { describe, expect, it } from 'vitest'
import type { Random } from '../src/random.ts'
import { drawSolveMs, phoneSolveTimes } from '../src/solve-times.ts'

function randomAt(next: number): Random {
  return { next: () => next, between: (min) => min, chance: () => false, lognormal: (median, sigma) => median * 10 + sigma }
}

describe('drawing a solve time', () => {
  it('draws from the lognormal placeholder until the times are measured', () => {
    expect(phoneSolveTimes.measured).toBe(false)
    expect(drawSolveMs(phoneSolveTimes, randomAt(0.5))).toBe(10_000.32)
  })

  it('draws one of the measured samples, each as likely as the others', () => {
    const measured = { measured: true, device: 'a test phone', samplesMs: [400, 900, 2100] } as const

    expect([0, 0.34, 0.67, 0.999].map((next) => drawSolveMs(measured, randomAt(next)))).toEqual([400, 900, 2100, 2100])
  })
})
