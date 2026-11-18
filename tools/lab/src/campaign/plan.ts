import type { Fault } from '../faults.ts'
import { kills } from '../kills.ts'
import { redisRestarts } from '../redis-restarts.ts'
import { dropPlan, type LabApproach, type UnmutatedDrop } from '../runs.ts'

const burst = 10_000
const stock = 1000
const correctApproaches = ['update', 'for_update', 'optimistic', 'redis', 'queue'] as const satisfies readonly LabApproach[]
type CorrectApproach = (typeof correctApproaches)[number]

export interface Kind {
  approach: CorrectApproach
  fault: Fault
}

export const kinds: readonly Kind[] = [
  ...correctApproaches.flatMap((approach) => [...kills, 'postgres-slowed' as const].map((fault) => ({ approach, fault }))),
  ...redisRestarts.map((fault) => ({ approach: 'redis' as const, fault })),
]

const firstTimeMostMs = 15_000
const firstKillMostMs = 8000
const secondKillAfterMs = { least: 7000, most: 10_000 }
const faultFreeSellOutP50Ms: Partial<Record<CorrectApproach, number>> = { update: 4493, redis: 594, queue: 416 }

export interface CampaignRun {
  index: number
  runSeed: number
  kind: Kind
  plan: UnmutatedDrop
}

function generator(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

export const runSeedOf = (seed: number, index: number): number => (Math.imul(seed, 0x9e3779b1) + index) >>> 0

export function kindOf(index: number): Kind {
  const kind = kinds[index % kinds.length]
  if (!kind) throw new Error(`run ${String(index)} has no kind`)
  return kind
}

export function campaignRun(seed: number, index: number): CampaignRun {
  const kind = kindOf(index)
  const runSeed = runSeedOf(seed, index)
  const random = generator(runSeed)
  const draw = (least: number, most: number) => least + Math.floor(random() * (most - least + 1))
  const sellOutMs = Math.floor(index / kinds.length) % 2 === 0 ? faultFreeSellOutP50Ms[kind.approach] : undefined
  const first = draw(0, sellOutMs ?? (kind.fault === 'worker-killed' ? firstKillMostMs : firstTimeMostMs))
  const faultAtMs = kind.fault === 'worker-killed' ? [first, first + draw(secondKillAfterMs.least, secondKillAfterMs.most)] : [first]
  const drop = dropPlan(kind.approach, burst, stock)
  const plan: UnmutatedDrop =
    kind.fault === 'postgres-slowed' ? { ...drop, fault: kind.fault, proxied: true, faultAtMs } : { ...drop, fault: kind.fault, faultAtMs }
  return { index, runSeed, kind, plan }
}
