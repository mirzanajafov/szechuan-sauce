import { tickFailedPhrase, tickRecoveredPhrase } from '@szechuan/contracts'

export interface TickFailure {
  worker: string
  at: string
  task: string
  failure: string
  recoveredAt: string | null
}

const failedBetween = ` ${tickFailedPhrase} `
const recoveredAtEnd = ` ${tickRecoveredPhrase}`

export function tickFailures(worker: string, log: string): TickFailure[] {
  const lines = log
    .split('\n')
    .filter(Boolean)
    .map((line) => ({ at: sortableTimestamp(line.slice(0, line.indexOf(' '))), message: line.slice(line.indexOf(' ') + 1) }))
    .sort((a, b) => (a.at < b.at ? -1 : Number(a.at > b.at)))
  const failures: TickFailure[] = []
  for (const { at, message } of lines) {
    const failedAt = message.indexOf(failedBetween)
    if (failedAt !== -1) {
      failures.push({ worker, at, task: taskEndingAt(message, failedAt), failure: message.slice(failedAt + failedBetween.length), recoveredAt: null })
    } else if (message.endsWith(recoveredAtEnd)) {
      const task = taskEndingAt(message, message.length - recoveredAtEnd.length)
      for (const failure of failures) if (failure.task === task && failure.recoveredAt === null) failure.recoveredAt = at
    }
  }
  return failures
}

export function breaksAConstraint({ failure }: TickFailure): boolean {
  return failure.includes('violates check constraint')
}

function taskEndingAt(message: string, end: number): string {
  return message.slice(message.lastIndexOf('] ', end) + 2, end)
}

function sortableTimestamp(rfc3339: string): string {
  return rfc3339.replace(/(?:\.(\d+))?Z$/, (_, fraction: string | undefined) => `.${(fraction ?? '').padEnd(9, '0')}Z`)
}
