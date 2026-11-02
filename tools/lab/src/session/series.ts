import { dropPlan, type Plan, postgresApproaches } from '../runs.ts'

export interface Series {
  anchor: Plan
  anchorFrom?: string
  cells: Plan[]
}

const stock = 1000
const cellsAt = (bursts: readonly number[]) => postgresApproaches.flatMap((approach) => bursts.map((burst) => dropPlan(approach, burst, stock)))
const e1b: Series = { anchor: dropPlan('update', 10_000, stock), cells: cellsAt([2500, 5000, 10_000]) }

export const series = new Map<string, Series>([
  ['e1b', e1b],
  ['e1b-20k', { anchor: e1b.anchor, anchorFrom: 'e1b', cells: cellsAt([20_000]) }],
])
