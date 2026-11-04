import { capacityPlan, dropPlan, type Plan, postgresApproaches } from '../runs.ts'

export interface Series {
  anchor: Plan
  anchorFrom?: string
  blocks: Plan[][]
  blockTurn?: number
  innerTurn?: number
}

const stock = 1000
const e1bBursts = [2500, 5000, 10_000]
const cellsAt = (bursts: readonly number[]) => postgresApproaches.flatMap((approach) => bursts.map((burst) => [dropPlan(approach, burst, stock)]))
const naiveWith = (databaseConnections: number) => e1bBursts.map((burst) => dropPlan('naive', burst, stock, databaseConnections))
const e1b: Series = { anchor: dropPlan('update', 10_000, stock), blocks: cellsAt(e1bBursts) }

const e1aRates = [100, 200, 400, 800, 1600, 3200]
const e1aBlock = (rate: number): Plan[] => [
  capacityPlan('update', rate),
  capacityPlan('for_update', rate),
  capacityPlan('optimistic', rate),
  capacityPlan('update', rate, 8),
  capacityPlan('update', rate, 64),
]

export const series = new Map<string, Series>([
  ['e1b', e1b],
  ['e1b-20k', { anchor: e1b.anchor, anchorFrom: 'e1b', blocks: cellsAt([20_000]) }],
  ['e1b-naive', { anchor: e1b.anchor, blocks: [20, 1, 4].map(naiveWith) }],
  ['e1a', { anchor: capacityPlan('update', 1600), blocks: e1aRates.map(e1aBlock), blockTurn: 2, innerTurn: 1 }],
])

function turned<T>(items: readonly T[], by: number): T[] {
  const start = by % items.length
  return [...items.slice(start), ...items.slice(0, start)]
}

export function cellOrder({ blocks, blockTurn = 1, innerTurn = 0 }: Series, sessionsStood: number): Plan[] {
  return turned(blocks, sessionsStood * blockTurn).flatMap((block) => turned(block, sessionsStood * innerTurn))
}

export function cellsOf({ blocks }: Series): Plan[] {
  return blocks.flat()
}
