import type { Random } from './random.ts'

export type SolveTimes = { measured: false; medianMs: number; sigma: number } | { measured: true; device: string; samplesMs: readonly [number, ...number[]] }

export const phoneSolveTimes: SolveTimes = { measured: false, medianMs: 1000, sigma: 0.32 }

export const scriptSolveTimes: SolveTimes = { measured: false, medianMs: 50, sigma: 0.32 }

export function drawSolveMs(times: SolveTimes, random: Random): number {
  if (!times.measured) return random.lognormal(times.medianMs, times.sigma)
  return times.samplesMs[Math.floor(random.next() * times.samplesMs.length)] ?? times.samplesMs[0]
}
