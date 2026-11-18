import type { Random } from './random.ts'

export const burstWindowMs = 1000
export const tailWindowMs = 30_000
export const tailShare = 0.1
export const capacityWindow = { warmUpMs: 3000, measuredMs: 10_000 }

export function burstBuyers(buyers: number): number {
  return buyers + Math.round(buyers * tailShare)
}

export function constantCount(perSecond: number, durationMs: number): number {
  return Math.floor((perSecond * durationMs) / 1000)
}

export function burstArrivals(buyers: number, random: Random): number[] {
  const spacing = burstWindowMs / buyers
  const burst = Array.from({ length: buyers }, (_, index) => -burstWindowMs / 2 + (index + 0.5) * spacing)
  const tail = Array.from({ length: burstBuyers(buyers) - buyers }, () => burstWindowMs / 2 + random.next() * tailWindowMs).sort((a, b) => a - b)
  return [...burst, ...tail]
}

export function constantArrival(index: number, perSecond: number): number {
  return (index * 1000) / perSecond
}

export function withEarlyArrivals(offsets: readonly number[], share: number, windowMs: number): number[] {
  const early = offsets.flatMap((_, index) => (Math.floor((index + 1) * share) > Math.floor(index * share) ? [index] : []))
  const earlyAt = new Map(early.map((index, rank) => [index, -windowMs + (rank * windowMs) / early.length]))
  return offsets.map((offset, index) => earlyAt.get(index) ?? offset)
}

export function constantArrivals(perSecond: number, durationMs: number): number[] {
  return Array.from({ length: constantCount(perSecond, durationMs) }, (_, index) => constantArrival(index, perSecond))
}
