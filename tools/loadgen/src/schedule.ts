import type { Random } from './random.ts'

export const burstWindowMs = 1000
export const tailWindowMs = 30_000
export const tailShare = 0.1
export const capacityWindow = { warmUpMs: 3000, measuredMs: 10_000 }

export function burstArrivals(buyers: number, random: Random): number[] {
  const spacing = burstWindowMs / buyers
  const burst = Array.from({ length: buyers }, (_, index) => -burstWindowMs / 2 + (index + 0.5) * spacing)
  const tail = Array.from({ length: Math.round(buyers * tailShare) }, () => burstWindowMs / 2 + random.next() * tailWindowMs).sort((a, b) => a - b)
  return [...burst, ...tail]
}

export function constantArrivals(perSecond: number, durationMs: number): number[] {
  return Array.from({ length: Math.floor((perSecond * durationMs) / 1000) }, (_, index) => (index * 1000) / perSecond)
}
