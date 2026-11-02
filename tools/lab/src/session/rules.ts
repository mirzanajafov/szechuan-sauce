import { fields } from '@szechuan/loadgen'
import type { QuietStats } from '../quiet.ts'
import type { Measured, ReportedVerdict } from '../runs.ts'

export type AnchorNumbers = Record<string, number | null>

const anchorLimit = 0.1

export function anchorNumbers(measured: Measured): AnchorNumbers {
  return measured.kind === 'drop'
    ? { timeToSellOutMs: measured.metrics.timeToSellOutMs, winnersPurchaseP50Ms: measured.metrics.purchase.winners.p50 }
    : { achieved: measured.metrics.achieved }
}

export interface Attempt {
  database: string
  problems: string[]
  asExpected: boolean
  verdict: ReportedVerdict
  quiet: QuietStats
}

export function tryAgain(attempts: readonly Attempt[], retries: number): boolean {
  const last = attempts.at(-1)
  return last !== undefined && last.problems.length > 0 && last.asExpected && attempts.length <= retries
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

function firstThatStood(past: readonly PastSession[]): PastSession | undefined {
  return past.filter(({ stood }) => stood).sort((a, b) => a.session - b.session)[0]
}

export function referenceAnchor(past: readonly PastSession[], now: AnchorNumbers): AnchorNumbers {
  return firstThatStood(past)?.anchor ?? now
}

export function heldAnchor(series: string, past: readonly PastSession[]): AnchorNumbers {
  const first = firstThatStood(past)
  if (!first) throw new Error(`the anchor is held to ${series}'s first session that stood, and ${series} has none`)
  return first.anchor
}

export function anchorDrift(first: AnchorNumbers, now: AnchorNumbers, series: string): string[] {
  return Object.entries(now).flatMap(([name, value]) => {
    const was = first[name]
    if (value === null || was === null || was === undefined) return [`the anchor's ${name} has nothing to compare`]
    const moved = value / was - 1
    return Math.abs(moved) <= anchorLimit ? [] : [`the anchor's ${name} moved ${(moved * 100).toFixed(1)}% from ${series}'s first session`]
  })
}

export function rotated<T>(items: readonly T[], by: number): T[] {
  const start = by % items.length
  return [...items.slice(start), ...items.slice(0, start)]
}
