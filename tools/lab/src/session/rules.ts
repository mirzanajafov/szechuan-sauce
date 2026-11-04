import { fields } from '@szechuan/loadgen'
import type { ClockReference, QuietStats } from '../quiet.ts'
import type { Measured, Plan, ReportedVerdict } from '../runs.ts'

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
  clockReference: ClockReference | null
}

export function tryAgain(attempts: readonly Attempt[], retries: number): boolean {
  const last = attempts.at(-1)
  return last !== undefined && last.problems.length > 0 && last.asExpected && attempts.length <= retries
}

const runRoles = ['anchor', 'cell', 'closing anchor'] as const

export type RunRole = (typeof runRoles)[number]

export interface PastSession {
  session: number
  stood: boolean
  anchor: AnchorNumbers
  clocks: Map<string, number>
}

function isRunRole(value: unknown): value is RunRole {
  return runRoles.some((role) => role === value)
}

function runKey(role: RunRole, plan: unknown): string {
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

function clocksOf(runs: unknown): Map<string, number> {
  const clocks = new Map<string, number>()
  for (const [index, run] of (Array.isArray(runs) ? runs : []).entries()) {
    const { plan, role, used, asExpected, attempts } = fields(run) ?? {}
    const key = runKey(isRunRole(role) ? role : index === 0 ? 'anchor' : 'cell', plan)
    const clock = clockOf(Array.isArray(attempts) ? attempts.at(-1) : undefined)
    if (used === true && asExpected === true && clock !== undefined && !clocks.has(key)) clocks.set(key, clock)
  }
  return clocks
}

export function pastSession(summary: unknown): PastSession {
  const { session, runAgain, runs } = fields(summary) ?? {}
  const anchor = anchorOf(summary)
  if (typeof session !== 'number' || typeof runAgain !== 'boolean' || !anchor)
    throw new Error('a session summary lacks its session number, its runAgain flag or its anchor numbers')
  return { session, stood: !runAgain, anchor, clocks: clocksOf(runs) }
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

export function clockReference(past: readonly PastSession[], role: RunRole, plan: Plan, sessionClock: number | undefined): ClockReference | null {
  if (sessionClock === undefined) return null
  const key = runKey(role, plan)
  const earliest = past
    .filter(({ stood, clocks }) => stood && clocks.has(key))
    .sort((a, b) => a.session - b.session)
    .at(0)
  const clock = earliest?.clocks.get(key)
  return earliest && clock !== undefined
    ? { clock, from: `the same ${role} in session ${String(earliest.session)}` }
    : { clock: sessionClock, from: "this session's first clean run" }
}

export function closingAnchorOf(opening: AnchorNumbers, closing: AnchorNumbers | undefined): { numbers: AnchorNumbers; drift: string[] } | null {
  return closing ? { numbers: closing, drift: anchorDrift(opening, closing, 'the opening anchor') } : null
}

export function whySentBack(run: { used: boolean; asExpected: boolean; attempts: readonly Attempt[] }): string | undefined {
  if (!run.asExpected) return "it gave a verdict that isn't its approach's"
  return run.used ? undefined : `it stayed unusable after its retries: ${run.attempts.at(-1)?.problems.join('; ') ?? ''}`
}

export async function cellsUntilSentBack<T extends { used: boolean; asExpected: boolean; attempts: readonly Attempt[] }>(
  plans: readonly Plan[],
  run: (plan: Plan) => Promise<T>,
  rehearsal: boolean,
): Promise<{ ran: T[]; sentBack: string | undefined }> {
  const ran: T[] = []
  for (const plan of plans) {
    const cell = await run(plan)
    ran.push(cell)
    const why = rehearsal ? undefined : whySentBack(cell)
    if (why !== undefined) return { ran, sentBack: `${JSON.stringify(plan)} sends this session back: ${why}` }
  }
  return { ran, sentBack: undefined }
}

export function runsAgain(
  openingDrift: readonly string[],
  closingAnchor: { drift: string[] } | null,
  runs: readonly { used: boolean; asExpected: boolean; attempts: readonly Attempt[] }[],
): boolean {
  return openingDrift.length > 0 || (closingAnchor?.drift.length ?? 0) > 0 || runs.some((run) => whySentBack(run) !== undefined)
}

export function rotated<T>(items: readonly T[], by: number): T[] {
  const start = by % items.length
  return [...items.slice(start), ...items.slice(0, start)]
}
