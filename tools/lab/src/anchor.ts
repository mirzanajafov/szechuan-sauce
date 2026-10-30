import { fields } from '@szechuan/loadgen'
import type { Outcome } from './runs.ts'

export type AnchorNumbers = Record<string, number | null>

const anchorLimit = 0.1

export function anchorNumbers(outcome: Outcome): AnchorNumbers {
  return outcome.kind === 'drop'
    ? { timeToSellOutMs: outcome.metrics.timeToSellOutMs, winnersPurchaseP50Ms: outcome.metrics.purchase.winners.p50 }
    : { achieved: outcome.metrics.achieved }
}

export interface PastSession {
  session: number
  stood: boolean
  anchor: AnchorNumbers
}

function anchorOf(summary: unknown): AnchorNumbers | undefined {
  const numbers = fields(fields(summary)?.anchor)?.numbers
  const entries = Object.entries(fields(numbers) ?? {})
  if (entries.length === 0 || entries.some(([, value]) => value !== null && typeof value !== 'number')) return undefined
  return Object.fromEntries(entries.map(([name, value]) => [name, typeof value === 'number' ? value : null]))
}

export function pastSession(summary: unknown): PastSession {
  const { session, runAgain } = fields(summary) ?? {}
  const anchor = anchorOf(summary)
  if (typeof session !== 'number' || typeof runAgain !== 'boolean' || !anchor)
    throw new Error('a session summary lacks its session number, its runAgain flag or its anchor numbers')
  return { session, stood: !runAgain, anchor }
}

export function referenceAnchor(past: readonly PastSession[], now: AnchorNumbers): AnchorNumbers {
  const first = past.filter(({ stood }) => stood).sort((a, b) => a.session - b.session)[0]
  return first ? first.anchor : now
}

export function anchorDrift(first: AnchorNumbers, now: AnchorNumbers): string[] {
  return Object.entries(now).flatMap(([name, value]) => {
    const was = first[name]
    if (value === null || was === null || was === undefined) return [`the anchor's ${name} has nothing to compare`]
    const moved = value / was - 1
    return Math.abs(moved) <= anchorLimit ? [] : [`the anchor's ${name} moved ${(moved * 100).toFixed(1)}% from the series' first session`]
  })
}

export function rotated<T>(items: readonly T[], by: number): T[] {
  const start = by % items.length
  return [...items.slice(start), ...items.slice(0, start)]
}
