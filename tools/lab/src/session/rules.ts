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

export type RunRole = 'anchor' | 'cell' | 'closing anchor'

export interface PastSession {
  session: number
  stood: boolean
  anchor: AnchorNumbers
  firstCleanClock: number | undefined
  clocks: Map<string, number>
}

const runRoles: readonly unknown[] = ['anchor', 'cell', 'closing anchor'] satisfies RunRole[]

function isRunRole(value: unknown): value is RunRole {
  return runRoles.includes(value)
}

function cellKey(role: RunRole, plan: unknown): string {
  return `${role} ${JSON.stringify(Object.entries(fields(plan) ?? {}).sort(([a], [b]) => a.localeCompare(b)))}`
}

function anchorOf(summary: unknown): AnchorNumbers | undefined {
  const numbers = fields(fields(summary)?.anchor)?.numbers
  const entries = Object.entries(fields(numbers) ?? {})
  if (entries.length === 0 || entries.some(([, value]) => value !== null && typeof value !== 'number')) return undefined
  return Object.fromEntries(entries.map(([name, value]) => [name, typeof value === 'number' ? value : null]))
}

function clockOf(attempt: unknown): number | undefined {
  const clock = fields(fields(attempt)?.quiet)?.processorPerformanceMean
  return typeof clock === 'number' ? clock : undefined
}

function isClean(attempt: unknown): boolean {
  const { problems, asExpected } = fields(attempt) ?? {}
  return asExpected === true && Array.isArray(problems) && problems.length === 0
}

function clocksOf(runs: unknown): Pick<PastSession, 'firstCleanClock' | 'clocks'> {
  const clocks = new Map<string, number>()
  let firstCleanClock: number | undefined
  for (const [index, run] of (Array.isArray(runs) ? runs : []).entries()) {
    const { plan, role, used, asExpected, attempts } = fields(run) ?? {}
    const tries: unknown[] = Array.isArray(attempts) ? attempts : []
    firstCleanClock ??= clockOf(tries.find(isClean))
    const key = cellKey(isRunRole(role) ? role : index === 0 ? 'anchor' : 'cell', plan)
    const clock = clockOf(tries.at(-1))
    if (used === true && asExpected === true && clock !== undefined && !clocks.has(key)) clocks.set(key, clock)
  }
  return { firstCleanClock, clocks }
}

export function pastSession(summary: unknown): PastSession {
  const { session, runAgain, runs } = fields(summary) ?? {}
  const anchor = anchorOf(summary)
  if (typeof session !== 'number' || typeof runAgain !== 'boolean' || !anchor)
    throw new Error('a session summary lacks its session number, its runAgain flag or its anchor numbers')
  return { session, stood: !runAgain, anchor, ...clocksOf(runs) }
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

export function clockReference(past: readonly PastSession[], role: RunRole, plan: Plan, sessionClock: number | undefined): ClockReference | undefined {
  if (sessionClock === undefined) return undefined
  const first = firstThatStood(past)
  const cellClock = first?.clocks.get(cellKey(role, plan))
  if (first?.firstCleanClock === undefined || cellClock === undefined) return { clock: sessionClock, from: "this session's first clean run" }
  const ratio = cellClock / first.firstCleanClock
  return {
    clock: sessionClock * ratio,
    from: `this session's first clean run times ${ratio.toFixed(3)}, the same ${role}'s ratio to it in session ${String(first.session)}`,
  }
}

export function closingAnchorOf(opening: AnchorNumbers, closing: AnchorNumbers | undefined): { numbers: AnchorNumbers; drift: string[] } | null {
  return closing ? { numbers: closing, drift: anchorDrift(opening, closing, 'the opening anchor') } : null
}

export function runsAgain(anchorStands: boolean, closingAnchor: { drift: string[] } | null, runs: readonly { used: boolean; asExpected: boolean }[]): boolean {
  return !anchorStands || (closingAnchor?.drift.length ?? 0) > 0 || runs.some((run) => !run.used || !run.asExpected)
}

export function rotated<T>(items: readonly T[], by: number): T[] {
  const start = by % items.length
  return [...items.slice(start), ...items.slice(0, start)]
}
