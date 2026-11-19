import { subPuzzles } from '@szechuan/pow'
import type { SolveResult } from './solver.ts'

export type RunStatus = { name: 'running' } | { name: 'complete' } | { name: 'failed'; reason: string }

export interface Run {
  device: string
  difficulty: number
  asked: number
  status: RunStatus
  results: readonly Pick<SolveResult, 'ms' | 'hashes'>[]
}

function statusOf(status: RunStatus): string {
  if (status.name === 'failed') return `failed: ${status.reason.replace(/\s+/g, ' ')}`
  return status.name === 'running' ? 'still running' : 'complete'
}

export function samplesText({ device, difficulty, asked, status, results }: Run): string {
  return [
    `device: ${device === '' ? 'unknown device' : device}`,
    `run: ${String(difficulty)} bits, ${String(subPuzzles)} sub-puzzles a challenge, ${String(results.length)} of ${String(asked)} solved, ${statusOf(status)}`,
    'ms,hashes',
    ...results.map(({ ms, hashes }) => `${ms.toFixed(1)},${String(hashes)}`),
  ].join('\n')
}
