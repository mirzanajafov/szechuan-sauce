import { subPuzzles } from '@szechuan/pow'
import type { SolveResult } from './solver.ts'

export type RunEnd = { name: 'running' } | { name: 'complete' } | { name: 'failed'; reason: string }

export interface Run {
  device: string
  difficulty: number
  asked: number
  end: RunEnd
  results: readonly Pick<SolveResult, 'ms' | 'hashes'>[]
}

function endOf(end: RunEnd): string {
  if (end.name === 'failed') return `failed: ${end.reason.replace(/\s+/g, ' ')}`
  return end.name === 'running' ? 'still running' : 'complete'
}

export function samplesText({ device, difficulty, asked, end, results }: Run): string {
  return [
    `device: ${device === '' ? 'unknown device' : device}`,
    `run: ${String(difficulty)} bits, ${String(subPuzzles)} sub-puzzles a challenge, ${String(results.length)} of ${String(asked)} solved, ${endOf(end)}`,
    'ms,hashes',
    ...results.map(({ ms, hashes }) => `${ms.toFixed(1)},${String(hashes)}`),
  ].join('\n')
}
