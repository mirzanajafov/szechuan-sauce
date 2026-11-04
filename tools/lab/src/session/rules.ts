import { fields } from '@szechuan/loadgen'
import type { QuietStats } from '../quiet.ts'
import type { Measured, Plan, ReportedVerdict } from '../runs.ts'

export type AnchorNumbers = Record<string, number | null>

const anchorLimit = 0.1

export function anchorNumbers(measured: Measured): AnchorNumbers {
  return measured.kind === 'drop'
    ? { timeToSellOutMs: measured.metrics.timeToSellOutMs, winnersPurchaseP50Ms: measured.metrics.purchase.winners.p50 }
    : { achieved: measured.metrics.achieved }
}

export interface ClockReference {
  clock: number
  from: string
}

export interface Attempt {
  database: string
  problems: string[]
  asExpected: boolean
  verdict: ReportedVerdict
  quiet: QuietStats
  clockReference: ClockReference | null
}

export function tryAgain(attempts: readonly Attempt[], retries: number): boolean {
  const last = attempts.at(-1)
  return last !== undefined && last.problems.length > 0 && last.asExpected && attempts.length <= retries
}

export interface PastSession {
  session: number
  stood: boolean
  anchor: AnchorNumbers
  clocks: Map<string, number>
}

const cellKey = (plan: unknown) => JSON.stringify(plan)

function anchorOf(summary: unknown): AnchorNumbers | undefined {
  const numbers = fields(fields(summary)?.anchor)?.numbers
  const entries = Object.entries(fields(numbers) ?? {})
  if (entries.length === 0 || entries.some(([, value]) => value !== null && typeof value !== 'number')) return undefined
  return Object.fromEntries(entries.map(([name, value]) => [name, typeof value === 'number' ? value : null]))
}

function cellClocks(runs: unknown): Map<string, number> {
  const clocks = new Map<string, number>()
  for (const run of Array.isArray(runs) ? runs : []) {
    const { plan, used, asExpected, attempts } = fields(run) ?? {}
    const clock = Array.isArray(attempts) ? fields(fields(attempts.at(-1))?.quiet)?.processorPerformanceMean : undefined
    if (used === true && asExpected === true && typeof clock === 'number' && !clocks.has(cellKey(plan))) clocks.set(cellKey(plan), clock)
  }
  return clocks
}

export function pastSession(summary: unknown): PastSession {
  const { session, runAgain, runs } = fields(summary) ?? {}
  const anchor = anchorOf(summary)
  if (typeof session !== 'number' || typeof runAgain !== 'boolean' || !anchor)
    throw new Error('a session summary lacks its session number, its runAgain flag or its anchor numbers')
  return { session, stood: !runAgain, anchor, clocks: cellClocks(runs) }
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

export function anchorDrift(reference: AnchorNumbers, now: AnchorNumbers, from: string): string[] {
  return Object.entries(now).flatMap(([name, value]) => {
    const was = reference[name]
    if (value === null || was === null || was === undefined) return [`the anchor's ${name} has nothing to compare`]
    const moved = value / was - 1
    return Math.abs(moved) <= anchorLimit ? [] : [`the anchor's ${name} moved ${(moved * 100).toFixed(1)}% from ${from}`]
  })
}

export function clockReference(past: readonly PastSession[], plan: Plan, sessionClock: number | undefined): ClockReference | undefined {
  const first = firstThatStood(past)
  const clock = first?.clocks.get(cellKey(plan))
  if (first && clock !== undefined) return { clock, from: `the same cell in session ${String(first.session)}` }
  return sessionClock === undefined ? undefined : { clock: sessionClock, from: "this session's first clean run" }
}

export function rotated<T>(items: readonly T[], by: number): T[] {
  const start = by % items.length
  return [...items.slice(start), ...items.slice(0, start)]
}
