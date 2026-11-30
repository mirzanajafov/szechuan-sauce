import { describe, expect, it } from 'vitest'
import type { Random } from '../src/random.ts'
import { drawSolveMs } from '../src/solve-times.ts'

function randomAt(next: number): Random {
  return { next: () => next, between: (min) => min, chance: () => false, lognormal: (median) => median }
}

describe('drawing a solve time', () => {
  it('draws one of the samples, each as likely as the others', () => {
    const times = { device: 'a test phone', samplesMs: [400, 900, 2100] } as const

    expect([0, 0.34, 0.67, 0.999].map((next) => drawSolveMs(times, randomAt(next)))).toEqual([400, 900, 2100, 2100])
  })
})
