import { subPuzzles } from '@szechuan/pow'
import type { SolveResult } from './solver.ts'

export function samplesText(device: string, difficulty: number, results: readonly Pick<SolveResult, 'ms' | 'hashes'>[]): string {
  return [
    device,
    `${String(difficulty)} bits, ${String(results.length)} challenges of ${String(subPuzzles)} sub-puzzles`,
    'ms,hashes',
    ...results.map(({ ms, hashes }) => `${ms.toFixed(1)},${String(hashes)}`),
  ].join('\n')
}
