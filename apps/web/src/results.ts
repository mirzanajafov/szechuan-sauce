import type { Approach } from '@szechuan/contracts'
import type { Campaign, DropRun, Fault, Floors, Role, Session } from './server/results-files.ts'

export interface Spread {
  median: number
  min: number
  max: number
}

export interface Validity {
  sessions: number
  stopped: { name: string; reason: string }[]
  runs: number
  used: number
  notCounted: string[]
}

export interface Cell {
  approach: Approach
  burst: number
  fault: Fault | null
  proxied: boolean
  role: Role
  runs: number
  asExpected: number
  neverSoldOut: number
  soldOutMs: Spread | undefined
  winnersP50Ms: Spread | undefined
  winnersP99Ms: Spread | undefined
  toldNoP50Ms: Spread | undefined
  errorShare: Spread | undefined
  maxOversell: Spread | undefined
  unsold: Spread | undefined
  stuck: Spread | undefined
  earlierLoserShare: Spread | undefined
}

export interface CapacityCell {
  approach: Approach
  connections: number
  sessions: number
  sustainedNothing: number
  sustained: Spread | undefined
  ceiling: Spread | undefined
}

export interface FaultKind {
  approach: Approach
  fault: Fault
  runs: number
  wrong: number
  landed: Map<string, number>
}

const present = <T>(value: T | null): value is T => value !== null

export function spreadOf(values: readonly number[]): Spread | undefined {
  const sorted = [...values].sort((a, b) => a - b)
  const low = sorted[Math.floor((sorted.length - 1) / 2)]
  const high = sorted[Math.ceil((sorted.length - 1) / 2)]
  const min = sorted[0]
  const max = sorted.at(-1)
  if (low === undefined || high === undefined || min === undefined || max === undefined) return undefined
  return { median: (low + high) / 2, min, max }
}

const stood = (sessions: readonly Session[]) => sessions.filter((session) => session.stoppedBy === null)

export function validityOf(sessions: readonly Session[]): Validity {
  return {
    sessions: sessions.length,
    stopped: sessions.flatMap(({ name, stoppedBy }) => (stoppedBy === null ? [] : [{ name, reason: stoppedBy }])),
    runs: sessions.reduce((total, session) => total + session.runs, 0),
    used: sessions.reduce((total, session) => total + session.used, 0),
    notCounted: sessions.flatMap((session) => session.notCounted),
  }
}

function cellOf(runs: readonly DropRun[], { approach, burst, fault, proxied, role }: DropRun): Cell {
  const spread = (value: (run: DropRun) => number | null) => spreadOf(runs.map(value).filter(present))
  return {
    approach,
    burst,
    fault,
    proxied,
    role,
    runs: runs.length,
    asExpected: runs.filter((run) => run.asExpected).length,
    neverSoldOut: runs.filter((run) => run.soldOutMs === null).length,
    soldOutMs: spread((run) => run.soldOutMs),
    winnersP50Ms: spread((run) => run.winnersP50Ms),
    winnersP99Ms: spread((run) => run.winnersP99Ms),
    toldNoP50Ms: spread((run) => run.toldNoP50Ms),
    errorShare: spread((run) => run.errorShare),
    maxOversell: spread((run) => run.maxOversell),
    unsold: spread((run) => run.unsold),
    stuck: spread((run) => (run.maxOversell > 0 ? null : run.stuck)),
    earlierLoserShare: spread((run) => run.earlierLoserShare),
  }
}

const anchors = new Set<Role>(['anchor', 'closing anchor'])

export function cellsOf(sessions: readonly Session[]): Cell[] {
  const groups = new Map<string, DropRun[]>()
  for (const run of stood(sessions).flatMap((session) => session.drops)) {
    if (anchors.has(run.role) || !(run.used || run.role === 'probe')) continue
    const key = [run.approach, run.burst, run.fault, run.proxied, run.role].join('|')
    groups.set(key, [...(groups.get(key) ?? []), run])
  }
  return [...groups.values()].flatMap((runs) => (runs[0] ? [cellOf(runs, runs[0])] : []))
}

export function capacitiesOf(sessions: readonly Session[]): CapacityCell[] {
  const groups = new Map<string, { approach: Approach; connections: number; sustained: (number | null)[]; ceiling: number[] }>()
  for (const { approach, connections, sustained, ceiling } of stood(sessions).flatMap((session) => session.capacities)) {
    const key = `${approach} ${String(connections)}`
    const group = groups.get(key) ?? { approach, connections, sustained: [], ceiling: [] }
    group.sustained.push(sustained)
    group.ceiling.push(ceiling)
    groups.set(key, group)
  }
  return [...groups.values()].map(({ approach, connections, sustained, ceiling }) => ({
    approach,
    connections,
    sessions: ceiling.length,
    sustainedNothing: sustained.filter((value) => value === null).length,
    sustained: spreadOf(sustained.filter(present)),
    ceiling: spreadOf(ceiling),
  }))
}

export function floorsOf(sessions: readonly Session[]): Record<keyof Floors, Spread | undefined> {
  const floors = stood(sessions).map((session) => session.floors)
  return {
    fsyncPerSecond: spreadOf(floors.map((floor) => floor.fsyncPerSecond)),
    selectP50Ms: spreadOf(floors.map((floor) => floor.selectP50Ms)),
    emptyEndpointP50Ms: spreadOf(floors.map((floor) => floor.emptyEndpointP50Ms)),
  }
}

export function faultKindsOf({ runs }: Campaign): FaultKind[] {
  const groups = new Map<string, FaultKind>()
  for (const run of runs) {
    const key = `${run.approach} ${run.fault}`
    const group = groups.get(key) ?? { approach: run.approach, fault: run.fault, runs: 0, wrong: 0, landed: new Map<string, number>() }
    group.runs += 1
    group.wrong += run.wrong
    for (const path of new Set(run.paths)) group.landed.set(path, (group.landed.get(path) ?? 0) + 1)
    groups.set(key, group)
  }
  return [...groups.values()]
}
