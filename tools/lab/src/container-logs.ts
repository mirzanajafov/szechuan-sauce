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

export interface LogsRead {
  workers: { tickFailures: TickFailure[]; linesRead: Record<string, number> } | string
  postgres: { refusedWrites: RefusedWrite[]; linesRead: Record<string, number> } | string
}

const tickFailedBetween = ' failed, and the same failure is retried quietly: '
const tickRecoveredAtEnd = ' works again'
const checkRefusal = /ERROR: {2}new row for relation "([^"]+)" violates check constraint "([^"]+)"/

export function parseTickFailures(worker: string, log: string): TickFailure[] {
  const failures: TickFailure[] = []
  for (const { at, message } of timestamped(log)) {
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

export function parseRefusedWrites(log: string): RefusedWrite[] {
  return timestamped(log).flatMap(({ at, message }) => {
    const [, relation, constraint] = checkRefusal.exec(message) ?? []
    return relation === undefined || constraint === undefined ? [] : [{ at, relation, constraint }]
  })
}

export function linesIn(log: string): number {
  return log.split('\n').filter(Boolean).length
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
  const said = [
    typeof postgres === 'string' ? `Postgres's log ${postgres}` : refusedBy(refusedConstraints(postgres.refusedWrites)),
    ...(typeof workers === 'string' ? [`the workers' logs ${workers}`] : tickFailureLines(workers.tickFailures)),
  ].filter((line) => line !== undefined)
  return said.length === 0 ? "its containers' logs show no failed tick and no refused write" : `its containers' logs say: ${said.join('; ')}`
}

function timestamped(log: string): { at: string; message: string }[] {
  return log
    .split('\n')
    .filter(Boolean)
    .map((line) => ({ at: sortableTimestamp(line.slice(0, line.indexOf(' '))), message: line.slice(line.indexOf(' ') + 1) }))
    .sort((a, b) => (a.at < b.at ? -1 : Number(a.at > b.at)))
}

function taskEndingAt(message: string, end: number): string {
  return message.slice(message.lastIndexOf('] ', end) + 2, end)
}

function sortableTimestamp(rfc3339: string): string {
  return rfc3339.replace(/(?:\.(\d+))?Z$/, (_, fraction: string | undefined) => `.${(fraction ?? '').padEnd(9, '0')}Z`)
}
