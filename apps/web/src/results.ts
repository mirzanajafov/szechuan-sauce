import type { Approach } from '@szechuan/contracts'
import { percentile, realPercentileFrom } from './pow-samples.ts'
import {
  type Campaign,
  caseOf,
  type DropRun,
  type E5Run,
  type Fault,
  type Floors,
  type LineOrder,
  type PhoneRun,
  type Role,
  type Session,
  type Stop,
} from './server/results-files.ts'

export interface Spread {
  median: number
  min: number
  max: number
}

export interface Validity {
  sessions: number
  stopped: { name: string; stop: Stop }[]
  runs: number
  used: number
  notCounted: string[]
  probes: number
}

export interface RoomCell {
  share: number
  rate: number
  lineOrder: LineOrder
  humans: Spread | undefined
  joined: Spread | undefined
  admitted: Spread | undefined
  admissionP50Ms: Spread | undefined
  admissionP99Ms: Spread | undefined
  lineInversions: Spread | undefined
}

export interface FleetCell {
  addresses: number
  limits: boolean
  proofOfWork: boolean
  units: Spread | undefined
  holds: Spread | undefined
  hammerUnits: Spread | undefined
}

export interface SeriesSetup {
  burst: number
  stock: number
  earlyShare: number
}

export interface Cell {
  approach: Approach
  burst: number
  fault: Fault | null
  faultAtMs: number | null
  proxied: boolean
  role: Role
  runs: number
  used: number
  asExpected: number
  neverSoldOut: number
  soldOutMs: Spread | undefined
  holdP50Ms: Spread | undefined
  holdP99Ms: Spread | undefined
  soldOutAnswerP50Ms: Spread | undefined
  errorShare: Spread | undefined
  maxOversell: Spread | undefined
  unsold: Spread | undefined
  stuck: Spread | undefined
  earlierLoserShare: Spread | undefined
  room: RoomCell | undefined
  fleet: FleetCell | undefined
}

export interface ExpiryCell {
  sweepTickMs: number
  runs: number
  holds: Spread | undefined
  latenessP50Ms: Spread | undefined
  latenessP99Ms: Spread | undefined
  busyShare: Spread | undefined
}

export interface SolveCost {
  difficulty: number
  solves: number
  hashesPerSecond: number
  p50Ms: number
  p99Ms: number | undefined
}

export interface PhoneCost extends SolveCost {
  scaledFrom: number | undefined
}

export interface SweepSetup {
  approach: Approach
  burst: number
  stock: number
}

export interface CapacityCell {
  approach: Approach
  connections: number
  sessions: number
  sustainedNothing: number
  sustained: Spread | undefined
  ceiling: Spread | undefined
  probe: { runs: number; offered: number; achieved: Spread | undefined } | undefined
}

export interface FaultKind {
  approach: Approach
  fault: Fault
  runs: number
  wrong: number
  landed: [string, number][]
  outcomes: [string, number][]
}

const landings = new Set(['in the sell-out', 'after the sell-out', 'while settling', 'after settling', 'never landed'])

const present = <T>(value: T | null): value is T => value !== null

const known = (value: number | null | undefined): value is number => value !== null && value !== undefined

export function spreadOf(values: readonly number[]): Spread | undefined {
  const sorted = [...values].sort((a, b) => a - b)
  const low = sorted[Math.floor((sorted.length - 1) / 2)]
  const high = sorted[Math.ceil((sorted.length - 1) / 2)]
  const min = sorted[0]
  const max = sorted.at(-1)
  if (low === undefined || high === undefined || min === undefined || max === undefined) return undefined
  return { median: (low + high) / 2, min, max }
}

const stood = (sessions: readonly Session[]) => sessions.filter((session) => session.stop === null)

export function validityOf(sessions: readonly Session[]): Validity {
  const runs = stood(sessions).flatMap((session) => session.runs)
  const series = runs.filter((run) => run.role !== 'probe')
  return {
    sessions: sessions.length,
    stopped: sessions.flatMap(({ name, stop }) => (stop === null ? [] : [{ name, stop }])),
    runs: series.length,
    used: series.filter((run) => run.used).length,
    notCounted: series.flatMap((run) => run.notCounted),
    probes: runs.length - series.length,
  }
}

function cellOf(runs: readonly DropRun[], { approach, burst, fault, faultAtMs, proxied, role, room, fleet }: DropRun): Cell {
  const spread = (value: (run: DropRun) => number | null | undefined) => spreadOf(runs.map(value).filter(known))
  const unlessOversold = (value: (run: DropRun) => number | null) => spread((run) => (run.maxOversell > 0 ? null : value(run)))
  return {
    approach,
    burst,
    fault,
    faultAtMs,
    proxied,
    role,
    runs: runs.length,
    used: runs.filter((run) => run.used).length,
    asExpected: runs.filter((run) => run.asExpected).length,
    neverSoldOut: runs.filter((run) => run.soldOutMs === null).length,
    soldOutMs: spread((run) => run.soldOutMs),
    holdP50Ms: spread((run) => run.holdP50Ms),
    holdP99Ms: spread((run) => run.holdP99Ms),
    soldOutAnswerP50Ms: spread((run) => run.soldOutAnswerP50Ms),
    errorShare: spread((run) => run.errorShare),
    maxOversell: spread((run) => run.maxOversell),
    unsold: unlessOversold((run) => run.unsold),
    stuck: unlessOversold((run) => run.stuck),
    earlierLoserShare: spread((run) => run.earlierLoserShare),
    room: room && {
      share: room.share,
      rate: room.rate,
      lineOrder: room.lineOrder,
      humans: spread((run) => run.room?.humans),
      joined: spread((run) => run.room?.joined),
      admitted: spread((run) => run.room?.admitted),
      admissionP50Ms: spread((run) => run.room?.admissionP50Ms),
      admissionP99Ms: spread((run) => run.room?.admissionP99Ms),
      lineInversions: spread((run) => run.room?.lineInversions),
    },
    fleet: fleet && {
      addresses: fleet.addresses,
      limits: fleet.limits,
      proofOfWork: fleet.proofOfWork,
      units: spread((run) => run.fleet?.units),
      holds: spread((run) => run.fleet?.holds),
      hammerUnits: spread((run) => run.fleet?.hammerUnits),
    },
  }
}

const anchors = new Set<Role>(['anchor', 'closing anchor'])

export interface Setup {
  approach: Approach
  burst: number
  fault: Fault | null
  faultAtMs: number | null
  proxied: boolean
  role: Role
  room?: { share: number; rate: number; lineOrder: LineOrder } | undefined
  fleet?: { addresses: number; limits: boolean; proofOfWork: boolean } | undefined
}

export const setupKeyOf = ({ approach, burst, fault, faultAtMs, proxied, role, room, fleet }: Setup) =>
  [approach, burst, fault, faultAtMs, proxied, role, room?.share, room?.rate, room?.lineOrder, fleet?.addresses, fleet?.limits, fleet?.proofOfWork].join('|')

export function cellsOf(sessions: readonly Session[]): Cell[] {
  const counted = stood(sessions)
    .flatMap((session) => session.drops)
    .filter((run) => !anchors.has(run.role) && (run.used || run.role === 'probe'))
  return [...Map.groupBy(counted, setupKeyOf).values()].flatMap((runs) => (runs[0] ? [cellOf(runs, runs[0])] : []))
}

export function sameSetupIn(cells: readonly Cell[], setup: Setup): Cell | undefined {
  const key = setupKeyOf(setup)
  return cells.find((cell) => setupKeyOf(cell) === key)
}

export const faultFreeIn = (cells: readonly Cell[], cell: Cell) => sameSetupIn(cells, { ...cell, fault: null, faultAtMs: null })

export interface UnsoldRuns {
  commit: string
  approach: Approach
  fault: Fault | null
  runs: number
  most: number
  cause: string
}

export function unsoldOf(sessions: readonly Session[], causes: ReadonlyMap<string, string>): UnsoldRuns[] {
  const left = stood(sessions).flatMap(({ commit, drops }) =>
    drops.filter((run) => run.used && !anchors.has(run.role) && run.maxOversell === 0 && run.unsold > 0).map((run) => ({ commit, run })),
  )
  return [...Map.groupBy(left, ({ commit, run }) => `${commit} ${setupKeyOf(run)}`).values()].flatMap((group) => {
    const [first] = group
    if (first === undefined) return []
    const commit = first.commit.slice(0, 7)
    const { approach, fault } = first.run
    const cell = `${commit} ${approach} ${fault ?? 'no fault'}`
    const cause = causes.get(cell)
    if (cause === undefined) throw new Error(`a run of ${cell} ended with units unsold, and the results page has no cause written for it`)
    return [{ commit, approach, fault, runs: group.length, most: Math.max(...group.map(({ run }) => run.unsold)), cause }]
  })
}

export const soldOutBeforeTheFault = (cells: readonly Cell[]) =>
  cells.filter(({ faultAtMs, neverSoldOut, soldOutMs }) => faultAtMs !== null && neverSoldOut === 0 && soldOutMs !== undefined && soldOutMs.max < faultAtMs)

function onlyOne<T>(found: ReadonlyMap<string, T>, needs: string): T {
  const [one, ...others] = found.values()
  if (one === undefined || others.length > 0) throw new Error(`${needs}, and they have ${String(found.size)}: ${[...found.keys()].join(' and ')}`)
  return one
}

export function seriesSetupOf(series: string, sessions: readonly Session[]): SeriesSetup {
  const runs = stood(sessions)
    .flatMap((session) => session.drops)
    .filter((run) => !anchors.has(run.role))
  const { burst, stock } = onlyOne(
    new Map(runs.map(({ burst, stock }) => [`${String(burst)} buyers for ${String(stock)} units`, { burst, stock }])),
    `the results page needs ${series}'s runs to share one count of buyers and units`,
  )
  const earlyShare = onlyOne(
    new Map(runs.flatMap(({ room }) => (room ? [[`${String(room.earlyShare)} of them early`, room.earlyShare] as const] : []))),
    `the results page needs ${series}'s room runs to share one early share`,
  )
  return { burst, stock, earlyShare }
}

export function expiryCellsOf(sessions: readonly Session[]): ExpiryCell[] {
  const expiries = stood(sessions).flatMap((session) => session.drops.flatMap(({ expiry }) => (expiry ? [expiry] : [])))
  return [...Map.groupBy(expiries, (expiry) => expiry.sweepTickMs)]
    .sort(([a], [b]) => a - b)
    .map(([sweepTickMs, runs]) => ({
      sweepTickMs,
      runs: runs.length,
      holds: spreadOf(runs.map((run) => run.holds)),
      latenessP50Ms: spreadOf(runs.map((run) => run.latenessP50Ms)),
      latenessP99Ms: spreadOf(runs.map((run) => run.latenessP99Ms)),
      busyShare: spreadOf(runs.flatMap((run) => run.busyShares)),
    }))
}

export function sweepSetupOf(sessions: readonly Session[]): SweepSetup {
  return onlyOne(
    new Map(
      stood(sessions)
        .flatMap((session) => session.drops)
        .filter((run) => run.expiry !== undefined)
        .map(({ approach, burst, stock }) => [`${approach} with ${String(burst)} buyers for ${String(stock)} units`, { approach, burst, stock }]),
    ),
    "the results page needs E6's swept runs to share one setup",
  )
}

export function ladderOf(sessions: readonly Session[]): number[] {
  return [...new Set(stood(sessions).flatMap((session) => session.ladder))].sort((a, b) => a - b)
}

export function capacitiesOf(sessions: readonly Session[]): CapacityCell[] {
  const line = ({ approach, connections }: { approach: Approach; connections: number }) => `${approach} ${String(connections)}`
  const probes = Map.groupBy(
    stood(sessions).flatMap((session) => session.capacityProbes),
    line,
  )
  return [
    ...Map.groupBy(
      stood(sessions).flatMap((session) => session.capacities),
      line,
    ),
  ].flatMap(([key, capacities]) => {
    const [first] = capacities
    if (first === undefined) return []
    const probed = probes.get(key) ?? []
    return [
      {
        approach: first.approach,
        connections: first.connections,
        sessions: capacities.length,
        sustainedNothing: capacities.filter(({ sustained }) => sustained === null).length,
        sustained: spreadOf(capacities.map(({ sustained }) => sustained).filter(present)),
        ceiling: spreadOf(capacities.map(({ ceiling }) => ceiling)),
        probe: probed[0] && { runs: probed.length, offered: probed[0].offered, achieved: spreadOf(probed.map(({ achieved }) => achieved)) },
      },
    ]
  })
}

export function floorsOf(sessions: readonly Session[]): Record<keyof Floors, Spread | undefined> {
  const floors = stood(sessions).map((session) => session.floors)
  return {
    fsyncPerSecond: spreadOf(floors.map((floor) => floor.fsyncPerSecond)),
    selectP50Ms: spreadOf(floors.map((floor) => floor.selectP50Ms)),
    emptyEndpointP50Ms: spreadOf(floors.map((floor) => floor.emptyEndpointP50Ms)),
  }
}

export function faultKindsOf({ runs, cases }: Campaign): FaultKind[] {
  return [...Map.groupBy(runs, caseOf)].flatMap(([kind, kindRuns]) => {
    const [first] = kindRuns
    if (first === undefined) return []
    const counted = (cases.get(kind) ?? []).map((path): [string, number] => [path, kindRuns.filter((run) => run.paths.includes(path)).length])
    return [
      {
        approach: first.approach,
        fault: first.fault,
        runs: kindRuns.length,
        wrong: kindRuns.reduce((total, run) => total + run.wrong, 0),
        landed: counted.filter(([path]) => landings.has(path)),
        outcomes: counted.filter(([path]) => !landings.has(path)),
      },
    ]
  })
}

function costOf(difficulty: number, hashesPerSecond: number, timesMs: readonly number[]): SolveCost {
  const sorted = [...timesMs].sort((a, b) => a - b)
  const p99Ms = sorted.length >= realPercentileFrom ? percentile(sorted, 0.99) : undefined
  return { difficulty, solves: sorted.length, hashesPerSecond, p50Ms: percentile(sorted, 0.5), p99Ms }
}

export function scriptRunsOf(runs: readonly E5Run[]): { passed: E5Run[]; failed: E5Run[] } {
  const { passed = [], failed = [] } = Object.groupBy(runs, ({ passes }) => (passes ? 'passed' : 'failed'))
  if (passed.length === 0) throw new Error('no run in bench/results/e5 passed its checks, so the results page has no script to cost')
  return { passed, failed }
}

export const scriptCostOf = ({ difficulty, challengeHashes }: E5Run, hashesPerSecond: number): SolveCost =>
  costOf(difficulty, hashesPerSecond, challengeHashes.map((hashes) => (hashes / hashesPerSecond) * 1000))

export function phoneCostsOf({ runs }: PhoneRun): PhoneCost[] {
  const top = Math.max(...runs.map(({ difficulty }) => difficulty))
  return runs.map(({ difficulty, results }) => {
    const hashesPerSecond = (results.reduce((total, { hashes }) => total + hashes, 0) * 1000) / results.reduce((total, { ms }) => total + ms, 0)
    const scale = 2 ** (top - difficulty)
    const timesMs = difficulty === top ? results.map(({ ms }) => ms) : results.map(({ hashes }) => ((hashes * scale) / hashesPerSecond) * 1000)
    return { ...costOf(top, hashesPerSecond, timesMs), scaledFrom: difficulty === top ? undefined : difficulty }
  })
}
