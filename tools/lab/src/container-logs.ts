import type { SweepWindow } from '../../../apps/api/src/reservations/sweep-tally.ts'

export interface TickFailure {
  worker: string
  at: string
  task: string
  failure: string
  recoveredAt: string | null
}

export interface RefusedWrite {
  at: string
  relation: string
  constraint: string
}

export interface WallTime {
  count: number
  totalMs: number
  longestMs: number
  failed: number
}

export interface SettledOrphans {
  givenBack: number
  foundHeld: number
}

export interface SettledDrop {
  worker: string
  dropId: number
  since: 'its load' | 'a later pass'
  passes: WallTime
  loads: WallTime
  compares: WallTime
  orphans: SettledOrphans
  conflicts: number
}

export interface LoggedSweeps extends SweepWindow {
  at: string
}

export interface WorkerRead {
  tickFailures: TickFailure[]
  settledDrops: SettledDrop[]
  sweeps: LoggedSweeps[]
  linesRead: number
}

export interface PostgresRead {
  refusedWrites: RefusedWrite[]
  checkpoints: LoggedLine[]
  linesRead: number
}

export interface LoggedLine {
  at: string
  message: string
}

export interface LoopDelay {
  at: string
  p50Ms: number
  p99Ms: number
  maxMs: number
}

export interface LogsRead {
  workers: Record<string, WorkerRead | string>
  postgres: PostgresRead | string
}

const tickFailedBetween = ' failed, and the same failure is retried quietly: '
const tickRecoveredAtEnd = ' works again'
const checkRefusal = /ERROR: {2}new row for relation "([^"]+)" violates check constraint "([^"]+)"/
const wallTime = (kind: string) =>
  String.raw`(?<${kind}Count>\d+) in (?<${kind}Total>[\d.]+) ms, longest (?<${kind}Longest>[\d.]+) ms, (?<${kind}Failed>\d+) failed`
const settled = new RegExp(
  String.raw`the slots of drop (?<dropId>\d+) settled, kept since (?<since>its load|a later pass)\. Wall time: passes ${wallTime('passes')}\. Loads ${wallTime('loads')}\. Compares ${wallTime('compares')}\. Orphans (?<givenBack>\d+) given back, (?<foundHeld>\d+) found held\. Conflicts (?<conflicts>\d+)\.`,
)

const swept =
  /\[ExpirySweeper\] swept (?<released>\d+) expired holds in \d+ ticks over (?<spanMs>\d+) ms, busy [\d.]+ ms: (?<tickMs>\d+\.\d{2}(?: \d+\.\d{2})*)/

const checkpointed = /LOG: {2}checkpoint (?:starting|complete): /
const loopDelayLine = /event loop delay over \d+ ms past its \d+ ms timer: p50 (?<p50>[\d.]+) ms, p99 (?<p99>[\d.]+) ms, max (?<max>[\d.]+) ms/

export function checkpointLine(line: string): LoggedLine | undefined {
  const [logged] = timestamped([line])
  return logged && checkpointed.test(logged.message) ? logged : undefined
}

export function parseLoopDelays(lines: readonly string[]): LoopDelay[] {
  return timestamped(lines).flatMap(({ at, message }) => {
    const groups = loopDelayLine.exec(message)?.groups
    return groups?.p50 && groups.p99 && groups.max ? [{ at, p50Ms: Number(groups.p50), p99Ms: Number(groups.p99), maxMs: Number(groups.max) }] : []
  })
}

export function parseSweeps(lines: readonly string[]): LoggedSweeps[] {
  return timestamped(lines).flatMap(({ at, message }) => {
    const groups = swept.exec(message)?.groups
    if (!groups?.tickMs) return []
    return [{ at, released: Number(groups.released), spanMs: Number(groups.spanMs), tickMs: groups.tickMs.split(' ').map(Number) }]
  })
}

export function parseTickFailures(worker: string, lines: readonly string[]): TickFailure[] {
  const failures: TickFailure[] = []
  for (const { at, message } of timestamped(lines)) {
    const failedAt = message.indexOf(tickFailedBetween)
    if (failedAt !== -1) {
      failures.push({ worker, at, task: taskEndingAt(message, failedAt), failure: message.slice(failedAt + tickFailedBetween.length), recoveredAt: null })
    } else if (message.endsWith(tickRecoveredAtEnd)) {
      const task = taskEndingAt(message, message.length - tickRecoveredAtEnd.length)
      for (const failure of failures) if (failure.task === task && failure.recoveredAt === null) failure.recoveredAt = at
    }
  }
  return failures
}

export function parseSettledDrops(worker: string, lines: readonly string[]): SettledDrop[] {
  return lines.flatMap((line) => {
    const groups = settled.exec(line)?.groups
    if (!groups) return []
    const wall = (kind: string): WallTime => ({
      count: Number(groups[`${kind}Count`]),
      totalMs: Number(groups[`${kind}Total`]),
      longestMs: Number(groups[`${kind}Longest`]),
      failed: Number(groups[`${kind}Failed`]),
    })
    const since = groups.since === 'its load' ? 'its load' : 'a later pass'
    return [
      {
        worker,
        dropId: Number(groups.dropId),
        since,
        passes: wall('passes'),
        loads: wall('loads'),
        compares: wall('compares'),
        orphans: { givenBack: Number(groups.givenBack), foundHeld: Number(groups.foundHeld) },
        conflicts: Number(groups.conflicts),
      },
    ]
  })
}

export function refusedWrite(line: string): RefusedWrite | undefined {
  const [, relation, constraint] = checkRefusal.exec(line) ?? []
  return relation === undefined || constraint === undefined ? undefined : { at: line.slice(0, line.indexOf(' ')), relation, constraint }
}

export function tickFailureLines(failures: readonly TickFailure[]): string[] {
  const counted = new Map<string, number>()
  for (const { worker, task, failure } of failures) {
    const line = `${worker} failed ${task}: ${failure}`
    counted.set(line, (counted.get(line) ?? 0) + 1)
  }
  return [...counted].map(([line, count]) => (count === 1 ? line : `${line} (${String(count)} times)`))
}

export function refusedConstraints(refused: readonly RefusedWrite[]): string[] {
  return [...new Set(refused.map(({ constraint }) => constraint))]
}

export function refusedBy(constraints: readonly string[]): string | undefined {
  return constraints.length === 0 ? undefined : `a write was refused by ${constraints.join(', ')}`
}

export function logsSay({ workers, postgres }: LogsRead): string {
  const said = [postgresSays(postgres), ...Object.entries(workers).flatMap(workerSays)].filter((line) => line !== undefined)
  return said.length === 0 ? "its containers' logs show no failed tick and no refused write" : `its containers' logs say: ${said.join('; ')}`
}

function postgresSays(read: PostgresRead | string): string | undefined {
  if (typeof read === 'string') return `Postgres's log ${read}`
  return read.linesRead === 0 ? 'Postgres logged nothing' : refusedBy(refusedConstraints(read.refusedWrites))
}

function workerSays([worker, read]: [string, WorkerRead | string]): string[] {
  if (typeof read === 'string') return [`${worker}'s log ${read}`]
  return read.linesRead === 0 ? [`${worker} logged nothing`] : tickFailureLines(read.tickFailures)
}

function timestamped(lines: readonly string[]): { at: string; message: string }[] {
  return lines
    .map((line) => ({ at: line.slice(0, line.indexOf(' ')), message: line.slice(line.indexOf(' ') + 1) }))
    .sort((a, b) => (a.at < b.at ? -1 : Number(a.at > b.at)))
}

function taskEndingAt(message: string, end: number): string {
  return message.slice(message.lastIndexOf('] ', end) + 2, end)
}
