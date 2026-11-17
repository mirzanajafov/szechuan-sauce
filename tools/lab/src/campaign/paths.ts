import type { FaultLog } from '../faults.ts'
import { timesTaken } from '../injection.ts'
import type { Run } from '../runs.ts'
import { type Kind, kinds } from './plan.ts'

export type RunRead = Pick<Run, 'faultLog' | 'verdict' | 'endedAt' | 'settledAt' | 'records' | 'reconciler'>

const landings = ['in the sell-out', 'after the sell-out', 'while settling', 'after settling', 'never landed']
const settleLinePaths = ['orphans given back by the reconciler', 'orphans found held', 'no settle line']
const keeperPaths = ['the keeper was in a statement', 'between statements', 'taken over before the restart', 'not taken over before the restart']
const keeperApproaches: readonly Kind['approach'][] = ['redis', 'queue']

function kindPaths({ approach, fault }: Kind): string[] {
  if (fault === 'api-killed') return ['purchases in flight at the kill', 'buyers left without a final answer', ...(approach === 'redis' ? settleLinePaths : [])]
  if (fault === 'worker-killed') return keeperApproaches.includes(approach) ? keeperPaths : []
  if (fault === 'postgres-slowed') return ['sold out inside the slowed window', 'sold out outside it', 'never sold out']
  return [...settleLinePaths, 'slot conflicts at settling', ...(fault === 'redis-tail-lost' ? ['the cut lost writes'] : [])]
}

export const pathsFor = (kind: Kind): string[] => [...landings, ...kindPaths(kind)]

function landedTimes(kind: Kind, log: FaultLog | undefined): (number | null)[] {
  if (log?.slowdown) return [log.slowdown.slowed.answeredAt]
  if (log?.outage) return [log.outage.stoppedAt === null ? null : log.outage.stopSentAt]
  return Array.from({ length: timesTaken(kind.fault) }, (_, kill) => log?.downtimes[kill]?.killedAt ?? null)
}

function landing(at: number | null, run: RunRead): string {
  if (at === null) return 'never landed'
  if (at >= run.settledAt) return 'after settling'
  if (at >= run.endedAt) return 'while settling'
  const soldOutAt = run.verdict.soldOutAt?.getTime()
  return soldOutAt !== undefined && at >= soldOutAt ? 'after the sell-out' : 'in the sell-out'
}

function settleLine({ reconciler }: RunRead): string[] {
  if (typeof reconciler !== 'object') return ['no settle line']
  return [
    ...(reconciler.orphans.givenBack > 0 ? ['orphans given back by the reconciler'] : []),
    ...(reconciler.orphans.foundHeld > 0 ? ['orphans found held'] : []),
  ]
}

function apiKillPaths(kind: Kind, run: RunRead, killedAt: number | null): string[] {
  const inFlight = killedAt !== null && run.records.some(({ type, sentAt, endedAt }) => type === 'purchase' && sentAt < killedAt && endedAt > killedAt)
  const unanswered = (run.verdict.unknownOutcomes ?? 0) > 0
  return [
    ...(inFlight ? ['purchases in flight at the kill'] : []),
    ...(unanswered ? ['buyers left without a final answer'] : []),
    ...(kind.approach === 'redis' ? settleLine(run) : []),
  ]
}

function keeperKillPaths(log: FaultLog | undefined): string[] {
  return (log?.downtimes ?? []).flatMap(({ killedAt, keeper }) =>
    killedAt === null || !keeper
      ? []
      : [
          keeper.statementRunning ? 'the keeper was in a statement' : 'between statements',
          keeper.takenOverAfterMs === null ? 'not taken over before the restart' : 'taken over before the restart',
        ],
  )
}

function slowedPaths(run: RunRead): string[] {
  const slowdown = run.faultLog?.slowdown
  const from = slowdown?.slowed.answeredAt ?? null
  if (from === null) return []
  const to = slowdown?.restored.answeredAt ?? Infinity
  const soldOutAt = run.verdict.soldOutAt?.getTime()
  if (soldOutAt === undefined) return ['never sold out']
  return [soldOutAt >= from && soldOutAt <= to ? 'sold out inside the slowed window' : 'sold out outside it']
}

function restartPaths(kind: Kind, run: RunRead): string[] {
  const { reconciler } = run
  const conflicts = typeof reconciler === 'object' && reconciler.conflicts > 0
  const lostWrites = kind.fault === 'redis-tail-lost' && (run.faultLog?.outage?.cut?.firstLostWriteAt ?? null) !== null
  return [...settleLine(run), ...(conflicts ? ['slot conflicts at settling'] : []), ...(lostWrites ? ['the cut lost writes'] : [])]
}

export function pathsOf(kind: Kind, run: RunRead): string[] {
  const landed = landedTimes(kind, run.faultLog)
  const where = landed.map((at) => landing(at, run))
  if (kind.fault === 'api-killed') return [...where, ...apiKillPaths(kind, run, landed[0] ?? null)]
  if (kind.fault === 'worker-killed') return [...where, ...(keeperApproaches.includes(kind.approach) ? keeperKillPaths(run.faultLog) : [])]
  if (kind.fault === 'postgres-slowed') return [...where, ...slowedPaths(run)]
  return [...where, ...restartPaths(kind, run)]
}

export const kindName = ({ approach, fault }: Kind): string => `${approach} ${fault}`

export function pathTable(lines: readonly { kind: Kind; paths: readonly string[] }[]): Record<string, Record<string, number>> {
  const table = Object.fromEntries(kinds.map((kind) => [kindName(kind), Object.fromEntries(pathsFor(kind).map((path) => [path, 0]))]))
  for (const { kind, paths } of lines) {
    const counts = table[kindName(kind)]
    if (!counts) throw new Error(`${kindName(kind)} is no campaign kind`)
    for (const path of paths) counts[path] = (counts[path] ?? 0) + 1
  }
  return table
}
