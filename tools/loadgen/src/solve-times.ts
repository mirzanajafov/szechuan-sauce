import type { Random } from './random.ts'

export type SolveTimes = { measured: false; medianMs: number; sigma: number } | { measured: true; device: string; samplesMs: readonly [number, ...number[]] }

export const phoneSolveTimes: SolveTimes = { measured: false, medianMs: 1000, sigma: 0.32 }

export const scriptSolveTimes: SolveTimes = {
  measured: true,
  device: 'openssl 3.5.7 speed on one P-core of the 12th Gen Intel(R) Core(TM) i7-1270P, SHA extensions on',
  samplesMs: [
    207.2, 338.7, 358.4, 305.9, 127.8, 400.3, 217.1, 308.2, 187.6, 219.6, 358.9, 238, 293.1, 305, 328.3, 241.5, 293.1, 355.5, 335.3, 190.6, 306.6, 338.1, 113.4,
    377.3, 168.8, 352.5, 281.4, 139.3, 361.8, 322.5, 198.4, 293.6, 332.9, 496.2, 444.2, 237.3, 261.6, 277.2, 308.5, 324.9, 272.3, 312.5, 166.3, 310.6, 367.8,
    375.1, 266.1, 153.9, 333.5, 222, 335.1, 117.4, 340.8, 242.3, 246.5, 334.6, 409.5, 327.5, 181.9, 193.8, 310.6, 270.9, 502.4, 166.9, 295.7, 232.6, 283.3,
    145.7, 187.4, 224.7, 104.5, 309.6, 355.3, 529.1, 380.4, 290.4, 356.3, 319.7, 243.3, 266.3, 579.1, 496.3, 245.8, 394.8, 426.3, 141.9, 207, 247.5, 557.1,
    280.8, 296.4, 150.9, 344.5, 151.9, 310.3, 455.6, 345.8, 259.3, 188.7, 332.8,
  ],
}

export function drawSolveMs(times: SolveTimes, random: Random): number {
  if (!times.measured) return random.lognormal(times.medianMs, times.sigma)
  return times.samplesMs[Math.floor(random.next() * times.samplesMs.length)] ?? times.samplesMs[0]
}
