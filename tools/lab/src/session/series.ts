import { dropPlan, type Plan, postgresApproaches } from '../runs.ts'

export interface Series {
  anchor: Plan
  anchorFrom?: string
  cells: Plan[]
  turn?: number
}

const stock = 1000
const e1bBursts = [2500, 5000, 10_000]
const cellsAt = (bursts: readonly number[]) => postgresApproaches.flatMap((approach) => bursts.map((burst) => dropPlan(approach, burst, stock)))
const naiveWith = (databaseConnections: number) => e1bBursts.map((burst) => dropPlan('naive', burst, stock, databaseConnections))
const e1b: Series = { anchor: dropPlan('update', 10_000, stock), cells: cellsAt(e1bBursts) }

export const series = new Map<string, Series>([
  ['e1b', e1b],
  ['e1b-20k', { anchor: e1b.anchor, anchorFrom: 'e1b', cells: cellsAt([20_000]) }],
  ['e1b-naive', { anchor: e1b.anchor, cells: [20, 1, 4].flatMap(naiveWith), turn: e1bBursts.length }],
])

export function cellOrder({ cells, turn = 1 }: Series, sessionsStood: number): Plan[] {
  const start = (sessionsStood * turn) % cells.length
  return [...cells.slice(start), ...cells.slice(0, start)]
}
