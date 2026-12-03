import { subPuzzles } from '@szechuan/pow'

export type RunStatus = { name: 'running' } | { name: 'complete' } | { name: 'failed'; reason: string }

export interface Run {
  device: string
  difficulty: number
  asked: number
  status: RunStatus
  results: readonly { ms: number; hashes: number }[]
}

export const realPercentileFrom = 100

const deviceLabel = 'device: '
const failedLabel = 'failed: '
const csvHeader = 'ms,hashes'
const runLine = /^run: (\d+) bits, (\d+) sub-puzzles a challenge, (\d+) of (\d+) solved, (.+)$/
const solveLine = /^(\d+\.\d),(\d+)$/

export function percentile(sorted: readonly number[], share: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)] ?? 0
}

function statusOf(status: RunStatus): string {
  if (status.name === 'failed') return `${failedLabel}${status.reason.replace(/\s+/g, ' ')}`
  return status.name === 'running' ? 'still running' : 'complete'
}

function statusIn(text: string): RunStatus | undefined {
  if (text === 'complete') return { name: 'complete' }
  if (text === 'still running') return { name: 'running' }
  return text.startsWith(failedLabel) ? { name: 'failed', reason: text.slice(failedLabel.length) } : undefined
}

export function samplesText({ device, difficulty, asked, status, results }: Run): string {
  return [
    `${deviceLabel}${device === '' ? 'unknown device' : device}`,
    `run: ${String(difficulty)} bits, ${String(subPuzzles)} sub-puzzles a challenge, ${String(results.length)} of ${String(asked)} solved, ${statusOf(status)}`,
    csvHeader,
    ...results.map(({ ms, hashes }) => `${ms.toFixed(1)},${String(hashes)}`),
  ].join('\n')
}

export function runOf(text: string): Run | undefined {
  const [deviceLine = '', runText = '', header, ...rows] = text.split('\n')
  const [, difficulty, puzzles, solved, asked, statusText = ''] = runLine.exec(runText) ?? []
  const status = statusIn(statusText)
  const results = rows.flatMap((row) => {
    const [, ms, hashes] = solveLine.exec(row) ?? []
    return ms === undefined || hashes === undefined ? [] : [{ ms: Number(ms), hashes: Number(hashes) }]
  })
  const inFormat = deviceLine.startsWith(deviceLabel) && header === csvHeader && Number(puzzles) === subPuzzles && results.length === rows.length
  const solvedAsSaid = results.length === Number(solved) && (status?.name !== 'complete' || results.length === Number(asked))
  if (!inFormat || status === undefined || !solvedAsSaid) return undefined
  return { device: deviceLine.slice(deviceLabel.length), difficulty: Number(difficulty), asked: Number(asked), status, results }
}
