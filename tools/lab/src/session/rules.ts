import { fields } from '@szechuan/contracts'
import type { ClockReference, QuietStats } from '../quiet.ts'
import { type FaultLog, landedWindow } from '../faults.ts'
import type { Expiry } from '../expiry.ts'
import type { RoomRecovery } from '../room-recovery.ts'
import { type Landing, landingOf } from '../kills.ts'
import type { CapacityMetrics, DropMetrics, Phases, Requests } from '../metrics.ts'
import type { ProxyPath } from '../proxy-path.ts'
import { mean } from '../statistics.ts'
import type { SettledDrop, SettledOrphans } from '../container-logs.ts'
import type { ClockRecord } from '../samplers.ts'
import { currentEpoch } from '../epoch.ts'
import type { Timed } from '../timed.ts'
import {
  databaseConnectionsOf,
  isDisturbed,
  type JudgedVerdict,
  type LabApproach,
  type Measured,
  type Plan,
  type ReportedExplained,
  type ReportedLogs,
  type ReportedVerdict,
  wrongBecause,
} from '../runs.ts'

export type AnchorNumbers = Record<string, number | null>

const anchorLimit = 0.1

export function anchorNumbers(measured: Measured): AnchorNumbers {
  return measured.kind === 'drop'
    ? { timeToSellOutMs: measured.metrics.timeToSellOutMs, winnersPurchaseP50Ms: measured.metrics.purchase.held.p50 }
    : { achieved: measured.metrics.achieved }
}

export interface Attempt extends ReportedExplained, ReportedLogs, JudgedVerdict {
  reconciler?: SettledDrop | string
  faultLog?: FaultLog
  path?: ProxyPath
  faultWindow?: Timed
  phases?: Phases
  roomRecovery?: RoomRecovery
  expiry?: Expiry
  database: string
  problems: string[]
  verdict: ReportedVerdict
  quiet: QuietStats
  wallClock: ClockRecord
}

export interface JudgedRun {
  role: RunRole
  used: boolean
  attempts: readonly Attempt[]
}

export function missingSettleLines(runs: readonly JudgedRun[]): number {
  return runs.filter(({ attempts }) => typeof attempts.at(-1)?.reconciler === 'string').length
}

export function tryAgain(role: RunRole, attempts: readonly Attempt[], retries: number): boolean {
  const last = attempts.at(-1)
  return role !== 'probe' && last !== undefined && last.problems.length > 0 && wrongBecause(last).length === 0 && attempts.length <= retries
}

export type RunRole = 'anchor' | 'cell' | 'closing anchor' | 'probe' | 'unsampled twin'

export function cellRole(plan: Plan): 'cell' | 'unsampled twin' {
  return plan.kind === 'drop' && plan.slotSampler === 'off' ? 'unsampled twin' : 'cell'
}

const measuredAlone = (role: unknown) => role === 'probe' || role === 'unsampled twin'

export interface PastSession {
  session: number
  epoch: number
  stood: boolean
  traced: boolean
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
    const { plan, role, attempts, used } = fields(run) ?? {}
    const cell = role === undefined ? index > 0 : role === 'cell' || (measuredAlone(role) && used === true)
    const clock = clockOf(Array.isArray(attempts) ? attempts.at(-1) : undefined)
    if (cell && clock !== undefined) clocks.set(planKey(plan), clock)
  }
  return clocks
}

export function pastSession(summary: unknown): PastSession {
  const { series, session, epoch = 1, runAgain, runs } = fields(summary) ?? {}
  const anchor = anchorOf(summary)
  if (typeof session !== 'number' || typeof runAgain !== 'boolean' || !anchor)
    throw new Error('a session summary lacks its session number, its runAgain flag or its anchor numbers')
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 1 || epoch > currentEpoch)
    throw new Error(`${String(series)} session ${String(session)} names epoch ${JSON.stringify(epoch)}, and epochs run from 1 to ${String(currentEpoch)}`)
  const trace = fields(fields(summary)?.settings)?.trace
  return { session, epoch, stood: !runAgain, traced: trace !== undefined && trace !== null, anchor, clocks: cellClocks(runs) }
}

export interface History {
  next: number
  past: PastSession[]
}

export function historyOf(summaries: readonly unknown[]): History {
  const sessions = summaries.map(pastSession)
  return { next: Math.max(0, ...sessions.map(({ session }) => session)) + 1, past: sessions.filter(({ epoch }) => epoch === currentEpoch) }
}

export function servesAsReference({ stood, traced }: Pick<PastSession, 'stood' | 'traced'>): boolean {
  return stood && !traced
}

export function firstThatStood(past: readonly PastSession[]): PastSession | undefined {
  return past.filter(servesAsReference).sort((a, b) => a.session - b.session)[0]
}

export function traceRefusal(series: string, past: readonly PastSession[]): string | undefined {
  if (firstThatStood(past)) return undefined
  return `${series} has no untraced session that stood in epoch ${String(currentEpoch)}, and a traced session never holds a series' anchor or its cells' clocks, so trace a later one`
}

export function referenceAnchor(past: readonly PastSession[], now: AnchorNumbers): AnchorNumbers {
  return firstThatStood(past)?.anchor ?? now
}

export interface FirstAnchor {
  from: string
  numbers: AnchorNumbers
}

export function heldAnchor(series: string, past: readonly PastSession[], rehearsal: boolean): FirstAnchor | undefined {
  const first = firstThatStood(past)
  if (first) return { from: series, numbers: first.anchor }
  if (rehearsal) return undefined
  throw new Error(`the anchor is held to ${series}'s first session that stood in epoch ${String(currentEpoch)}, and ${series} has none`)
}

export function firstAnchor(series: string, held: FirstAnchor | undefined, past: readonly PastSession[], now: AnchorNumbers): FirstAnchor {
  return held ?? { from: series, numbers: referenceAnchor(past, now) }
}

export function anchorDrift(reference: AnchorNumbers, now: AnchorNumbers, from: string): string[] {
  return Object.entries(now).flatMap(([name, value]) => {
    const was = reference[name]
    if (value === null || was === null || was === undefined) return [`the anchor's ${name} has nothing to compare`]
    return Math.abs(value - was) <= anchorLimit * was ? [] : [`the anchor's ${name} moved ${((value / was - 1) * 100).toFixed(1)}% from ${from}`]
  })
}

export function clockReference(past: readonly PastSession[], role: RunRole, plan: Plan, sessionClock: number | undefined): ClockReference | null {
  if (role === 'anchor' || role === 'closing anchor') return sessionClock === undefined ? null : { clock: sessionClock, from: "this session's first clean run" }
  const key = planKey(plan)
  const earliest = firstThatStood(past.filter(({ clocks }) => clocks.has(key)))
  const clock = earliest?.clocks.get(key)
  return earliest && clock !== undefined ? { clock, from: `the same ${role} in session ${String(earliest.session)}` } : null
}

export function whySentBack({ role, used, attempts }: JudgedRun): string | undefined {
  const last = attempts.at(-1)
  const wrong = last ? wrongBecause(last) : []
  if (wrong.length > 0) return wrong.join('; ')
  return used || measuredAlone(role) ? undefined : `it stayed unusable after its retries: ${last?.problems.join('; ') ?? ''}`
}

export async function runsUntilSentBack<T extends JudgedRun>(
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

export type JudgedAnchor = { numbers: AnchorNumbers; drift: string[] } | { numbers: AnchorNumbers; why: string }

export function judgedAnchor(reference: AnchorNumbers, run: JudgedRun & { numbers: AnchorNumbers }, from: string): JudgedAnchor {
  const why = whySentBack(run)
  return why === undefined ? { numbers: run.numbers, drift: anchorDrift(reference, run.numbers, from) } : { numbers: run.numbers, why }
}

export function anchorReasons(anchor: JudgedAnchor): string[] {
  return 'why' in anchor ? [anchor.why] : anchor.drift
}

export type AfterClosing = { runProbes: true } | { runProbes: false; sentBack?: string }

export function afterClosing(closing: JudgedAnchor | null, rehearsal: boolean): AfterClosing {
  if (closing === null) return { runProbes: false }
  const reasons = rehearsal ? [] : anchorReasons(closing)
  return reasons.length === 0 ? { runProbes: true } : { runProbes: false, sentBack: `the closing anchor sends this session back: ${reasons.join('; ')}` }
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
  probePlans,
  probesRan,
}: {
  cellPlans: readonly Plan[]
  cellsRan: number
  anchor: Plan
  closingRan: boolean
  probePlans: readonly Plan[]
  probesRan: number
}): PlannedRun[] {
  const cells = cellPlans.slice(cellsRan).map((plan): PlannedRun => ({ role: cellRole(plan), plan }))
  const probes = probePlans.slice(probesRan).map((plan): PlannedRun => ({ role: 'probe', plan }))
  return [...cells, ...(closingRan ? [] : [{ role: 'closing anchor' as const, plan: anchor }]), ...probes]
}

export function runsAgain(opening: JudgedAnchor, closing: JudgedAnchor | null, runs: readonly JudgedRun[]): boolean {
  return [opening, ...(closing ? [closing] : [])].some((anchor) => anchorReasons(anchor).length > 0) || runs.some((run) => whySentBack(run) !== undefined)
}

interface LineCapacity {
  approach: LabApproach
  databaseConnections: number
  sustained: number | null
  ceiling: number
}

type StepCapacity = Pick<CapacityMetrics, 'offered' | 'achieved' | 'sustained'>

type DropReading = Pick<DropMetrics, 'timeToSellOutMs'> & { purchase: Pick<DropMetrics['purchase'], 'held' | 'toldNo'> }

type Measurement = { kind: 'drop'; metrics: DropReading } | { kind: 'capacity'; metrics: StepCapacity }

interface MeasuredRun {
  plan: Plan
  role: RunRole
  used: boolean
  measured: Measurement
}

export function capacities(runs: readonly MeasuredRun[]): LineCapacity[] {
  const lines = new Map<string, { approach: LabApproach; databaseConnections: number; steps: StepCapacity[] }>()
  for (const { plan, role, used, measured } of runs) {
    if (role !== 'cell' || !used || measured.kind !== 'capacity') continue
    const databaseConnections = databaseConnectionsOf(plan)
    const key = `${plan.approach} ${String(databaseConnections)}`
    const line = lines.get(key) ?? { approach: plan.approach, databaseConnections, steps: [] }
    line.steps.push(measured.metrics)
    lines.set(key, line)
  }
  return [...lines.values()]
    .map(({ steps, ...line }) => {
      const ladder = steps.toSorted((a, b) => a.offered - b.offered)
      const firstMissed = ladder.findIndex(({ sustained }) => !sustained)
      const held = firstMissed === -1 ? ladder : ladder.slice(0, firstMissed)
      return { ...line, sustained: held.at(-1)?.offered ?? null, ceiling: Math.max(...ladder.map(({ achieved }) => achieved)) }
    })
    .toSorted((a, b) => a.approach.localeCompare(b.approach) || a.databaseConnections - b.databaseConnections)
}

interface PairSide {
  runs: number
  used: number
  timeToSellOutMs: number | null
  winnersPurchaseP50Ms: number | null
  losersPurchaseP99Ms: number | null
  othersCoresMean: number | null
  outsideVmMeanPercent: number | null
}

interface SamplerPair {
  approach: LabApproach
  burst: number
  sampled: PairSide
  unsampled: PairSide
}

type PairedRun = MeasuredRun & Pick<JudgedRun, 'attempts'>

function sideOf(runs: readonly PairedRun[]): PairSide {
  const readings = runs.flatMap(({ used, attempts, measured }) => {
    const quiet = attempts.at(-1)?.quiet
    return used && quiet && measured.kind === 'drop' ? [{ ...measured.metrics, quiet }] : []
  })
  const meanOf = (value: (reading: (typeof readings)[number]) => number | null) => {
    const values = readings.map(value).filter((one) => one !== null)
    return values.length === 0 ? null : mean(values)
  }
  return {
    runs: runs.length,
    used: readings.length,
    timeToSellOutMs: meanOf((reading) => reading.timeToSellOutMs),
    winnersPurchaseP50Ms: meanOf((reading) => reading.purchase.held.p50),
    losersPurchaseP99Ms: meanOf((reading) => reading.purchase.toldNo.p99),
    othersCoresMean: meanOf((reading) => reading.quiet.othersCoresMean),
    outsideVmMeanPercent: meanOf((reading) => reading.quiet.outsideVmMeanPercent),
  }
}

export function samplerPairs(runs: readonly PairedRun[]): SamplerPair[] {
  const pairs = new Map<string, { approach: LabApproach; burst: number; stock: number }>()
  for (const { role, plan } of runs)
    if (role === 'unsampled twin' && plan.kind === 'drop') pairs.set(JSON.stringify([plan.approach, plan.burst, plan.stock]), plan)
  return [...pairs.values()].map(({ approach, burst, stock }) => {
    const sideRuns = (role: RunRole) =>
      runs.filter(({ plan, ...run }) => run.role === role && plan.kind === 'drop' && plan.approach === approach && plan.burst === burst && plan.stock === stock)
    return { approach, burst, sampled: sideOf(sideRuns('cell')), unsampled: sideOf(sideRuns('unsampled twin')) }
  })
}

interface ProbeReading extends StepCapacity {
  approach: LabApproach
  databaseConnections: number
  used: boolean
}

export function probeReadings(runs: readonly MeasuredRun[]): ProbeReading[] {
  return runs.flatMap(({ plan, role, used, measured }) => {
    if (role !== 'probe' || measured.kind !== 'capacity') return []
    const { offered, achieved, sustained } = measured.metrics
    return [{ approach: plan.approach, databaseConnections: databaseConnectionsOf(plan), offered, achieved, sustained, used }]
  })
}

interface FaultReading {
  plan: Plan
  violations: number
  faultWindow: Timed | null
  landed: Timed | null
  landings: Landing[]
  requests: Requests
  phases: Phases | null
  takeoverGapsMs: (number | null)[]
  matchedAfterMs: (number | null)[]
  longestLoadMs: number | null
  stuck: number | null
  longestOverdueMs: number
  longestSlotOutMs: number | null
  orphans: SettledOrphans | null
  conflicts: number | null
  unknownOutcomes: number | null
  room: RoomRecovery | null
}

type FaultRun = Pick<JudgedRun, 'used' | 'attempts'> & {
  plan: Plan
  measured: { kind: 'drop'; metrics: Pick<DropMetrics, 'requests'> } | { kind: 'capacity' }
}

export function faultReadings(runs: readonly FaultRun[]): FaultReading[] {
  return runs.flatMap(({ plan, used, attempts, measured }) => {
    const last = attempts.at(-1)
    if (!used || !last || !isDisturbed(plan) || measured.kind !== 'drop') return []
    const { verdict, faultLog, faultWindow, phases } = last
    const reconciler = typeof last.reconciler === 'object' ? last.reconciler : undefined
    return [
      {
        plan,
        violations: verdict.violations,
        faultWindow: faultWindow ?? null,
        landed: faultLog ? landedWindow(faultLog) : null,
        landings: faultLog?.downtimes.map(landingOf) ?? [],
        requests: measured.metrics.requests,
        phases: phases ?? null,
        takeoverGapsMs: faultLog?.downtimes.flatMap(({ keeper }) => (keeper ? [keeper.takenOverAfterMs] : [])) ?? [],
        matchedAfterMs: verdict.recoveries.map(({ matchedAfterMs }) => matchedAfterMs),
        longestLoadMs: reconciler?.loads.longestMs ?? null,
        stuck: verdict.stuck,
        longestOverdueMs: verdict.longestOverdueMs,
        longestSlotOutMs: verdict.longestSlotOutMs,
        orphans: reconciler?.orphans ?? null,
        conflicts: reconciler?.conflicts ?? null,
        unknownOutcomes: verdict.unknownOutcomes,
        room: last.roomRecovery ?? null,
      },
    ]
  })
}
