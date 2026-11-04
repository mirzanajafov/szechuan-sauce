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
}

export interface JudgedRun {
  used: boolean
  asExpected: boolean
  attempts: readonly Attempt[]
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
  clocks: Map<string, number>
}

function planKey(plan: unknown): string {
  return JSON.stringify(Object.entries(fields(plan) ?? {}).sort(([a], [b]) => a.localeCompare(b)))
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

function cellClocks(runs: unknown): Map<string, number> {
  const clocks = new Map<string, number>()
  for (const [index, run] of (Array.isArray(runs) ? runs : []).entries()) {
    const { plan, role, attempts } = fields(run) ?? {}
    const cell = role === undefined ? index > 0 : role === 'cell'
    const clock = clockOf(Array.isArray(attempts) ? attempts.at(-1) : undefined)
    if (cell && clock !== undefined) clocks.set(planKey(plan), clock)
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
    return Math.abs(value - was) <= anchorLimit * was ? [] : [`the anchor's ${name} moved ${((value / was - 1) * 100).toFixed(1)}% from ${from}`]
  })
}

export function clockReference(past: readonly PastSession[], role: RunRole, plan: Plan, sessionClock: number | undefined): ClockReference | null {
  const tonight = sessionClock === undefined ? null : { clock: sessionClock, from: "this session's first clean run" }
  if (role !== 'cell') return tonight
  const key = planKey(plan)
  const earliest = firstThatStood(past.filter(({ clocks }) => clocks.has(key)))
  const clock = earliest?.clocks.get(key)
  return earliest && clock !== undefined ? { clock, from: `the same cell in session ${String(earliest.session)}` } : tonight
}

export function whySentBack(run: JudgedRun): string | undefined {
  if (!run.asExpected) return "it gave a verdict that isn't its approach's"
  return run.used ? undefined : `it stayed unusable after its retries: ${run.attempts.at(-1)?.problems.join('; ') ?? ''}`
}

export async function cellsUntilSentBack<T extends JudgedRun>(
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

export type ClosingAnchor = { numbers: AnchorNumbers; drift: string[] } | { why: string }

export function judgedClosingAnchor(
  opening: AnchorNumbers,
  closing: (JudgedRun & { numbers: AnchorNumbers }) | undefined,
  rehearsal: boolean,
): { closingAnchor: ClosingAnchor | null; sentBack: string | undefined } {
  if (!closing) return { closingAnchor: null, sentBack: undefined }
  const why = whySentBack(closing)
  const drift = why === undefined ? anchorDrift(opening, closing.numbers, 'the opening anchor') : []
  const reasons = why === undefined ? drift : [why]
  return {
    closingAnchor: why === undefined ? { numbers: closing.numbers, drift } : { why },
    sentBack: !rehearsal && reasons.length > 0 ? `the closing anchor sends this session back: ${reasons.join('; ')}` : undefined,
  }
}

export interface PlannedRun {
  role: RunRole
  plan: Plan
}

export function skippedRuns({
  cellPlans,
  cellsRan,
  anchor,
  closingRan,
}: {
  cellPlans: readonly Plan[]
  cellsRan: number
  anchor: Plan
  closingRan: boolean
}): PlannedRun[] {
  const cells = cellPlans.slice(cellsRan).map((plan): PlannedRun => ({ role: 'cell', plan }))
  return closingRan ? cells : [...cells, { role: 'closing anchor', plan: anchor }]
}

export function runsAgain(openingDrift: readonly string[], closingAnchor: ClosingAnchor | null, runs: readonly JudgedRun[]): boolean {
  const closingDrift = closingAnchor !== null && 'drift' in closingAnchor ? closingAnchor.drift : []
  return openingDrift.length > 0 || closingDrift.length > 0 || runs.some((run) => whySentBack(run) !== undefined)
}

export function rotated<T>(items: readonly T[], by: number): T[] {
  const start = by % items.length
  return [...items.slice(start), ...items.slice(0, start)]
}
