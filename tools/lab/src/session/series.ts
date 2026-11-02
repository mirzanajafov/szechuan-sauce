import { approaches, dropPlan, type Plan } from '../runs.ts'

export interface Series {
  anchor: Plan
  cells: Plan[]
}

const stock = 1000
const bursts = [2500, 5000, 10_000, 20_000]

export const series = new Map<string, Series>([
  [
    'e1b',
    {
      anchor: dropPlan('update', 10_000, stock),
      cells: approaches.flatMap((approach) => bursts.map((burst) => dropPlan(approach, burst, stock))),
    },
  ],
])
