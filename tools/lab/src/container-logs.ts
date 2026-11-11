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

export interface SettledDrop {
  worker: string
  dropId: number
  keeper: 'from its load' | 'after a takeover'
  passes: WallTime
  loads: WallTime
  compares: WallTime
}

export interface WorkerRead {
  tickFailures: TickFailure[]
  settledDrops: SettledDrop[]
  linesRead: number
}

export interface PostgresRead {
  refusedWrites: RefusedWrite[]
  linesRead: number
}

export interface LogsRead {
  workers: Record<string, WorkerRead | string>
  postgres: PostgresRead | string
}

const tickFailedBetween = ' failed, and the same failure is retried quietly: '
const tickRecoveredAtEnd = ' works again'
const checkRefusal = /ERROR: {2}new row for relation "([^"]+)" violates check constraint "([^"]+)"/
const wallTime = String.raw`(\d+) in ([\d.]+) ms, longest ([\d.]+) ms, (\d+) failed`
const settled = new RegExp(
  String.raw`the slots of drop (\d+) settled, kept (from its load|after a takeover)\. Wall time: passes ${wallTime}\. Loads ${wallTime}\. Compares ${wallTime}\.`,
)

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
    const found = settled.exec(line)
    if (!found) return []
    const [dropId, keeper, ...numbers] = found.slice(1)
    const [passes, loads, compares] = [0, 4, 8].map((at) => ({
      count: Number(numbers[at]),
      totalMs: Number(numbers[at + 1]),
      longestMs: Number(numbers[at + 2]),
      failed: Number(numbers[at + 3]),
    }))
    if (!passes || !loads || !compares || (keeper !== 'from its load' && keeper !== 'after a takeover')) return []
    return [{ worker, dropId: Number(dropId), keeper, passes, loads, compares }]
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
