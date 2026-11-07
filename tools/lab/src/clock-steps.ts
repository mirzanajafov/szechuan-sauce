import type { ClockInversion, ClockOverrun, Verdict, Violation } from '@szechuan/invariants'

export interface ClockReading {
  at: number
  offsetNs: number
  readNs: number
}

export interface ClockStep {
  from: number
  to: number
  byUs: number
  thresholdUs: number
}

const clockStepFloorNs = 10_000

export function clockSteps(readings: readonly ClockReading[]): ClockStep[] {
  return readings.slice(1).flatMap((next, index) => {
    const previous = readings[index]
    if (!previous) return []
    const byNs = next.offsetNs - previous.offsetNs
    const thresholdNs = clockStepFloorNs + (previous.readNs + next.readNs) / 2
    return Math.abs(byNs) > thresholdNs ? [{ from: previous.at, to: next.at, byUs: byNs / 1000, thresholdUs: thresholdNs / 1000 }] : []
  })
}

export interface ExplainedViolation {
  violation: Violation
  steps: ClockStep[]
}

export function stepsExplaining({ clockCauses = [] }: Violation, steps: readonly ClockStep[]): ClockStep[] {
  const explaining = clockCauses.map((cause) => (cause.kind === 'inversion' ? stepBetween(cause, steps) : stepsWithin(cause, steps)))
  return explaining.find((found) => found.length > 0) ?? []
}

function stepBetween({ atMicros, byMicros, resolutionUs }: ClockInversion, steps: readonly ClockStep[]): ClockStep[] {
  const due = atMicros - byMicros
  const between = steps.find((step) => {
    const slackUs = Math.abs(step.byUs) + step.thresholdUs + resolutionUs - Math.abs(byMicros)
    return step.byUs < 0 && slackUs >= 0 && Math.round(step.from * 1000) <= due + slackUs && Math.round(step.to * 1000) >= atMicros - slackUs
  })
  return between ? [between] : []
}

function stepsWithin({ atMicros, byMicros, withinMs, resolutionUs }: ClockOverrun, steps: readonly ClockStep[]): ClockStep[] {
  const within: ClockStep[] = []
  let reachUs = 0
  for (const step of steps.toReversed()) {
    const earliestUs = atMicros - withinMs * 1000 - reachUs - resolutionUs
    if (step.byUs > 0 && Math.round(step.from * 1000) <= atMicros + resolutionUs && Math.round(step.to * 1000) >= earliestUs) {
      within.unshift(step)
      reachUs += step.byUs + step.thresholdUs
    }
  }
  return reachUs + resolutionUs >= byMicros ? within : []
}

export function coincidences(explained: readonly ExplainedViolation[]): string[] {
  const bySteps = new Map<string, { steps: ClockStep[]; first: Violation; count: number }>()
  for (const { violation, steps } of explained) {
    const described = steps.map((step) => `${String(step.byUs)} µs at ${new Date(step.to).toISOString()}`).join(' and ')
    const seen = bySteps.get(described)
    bySteps.set(described, seen ? { ...seen, count: seen.count + 1 } : { steps, first: violation, count: 1 })
  }
  return [...bySteps].map(([described, { steps, first, count }]) => {
    const subject = steps.length === 1 ? `a clock step of ${described} explains` : `clock steps of ${described} explain`
    return `${subject} ${String(count)} ${count === 1 ? 'violation' : 'violations'}, the first ${first.invariant} "${first.message}"`
  })
}

export function explainedBySteps({ violations }: Verdict, steps: readonly ClockStep[]): ExplainedViolation[] {
  return violations.flatMap((violation) => {
    const explaining = stepsExplaining(violation, steps)
    return explaining.length > 0 ? [{ violation, steps: explaining }] : []
  })
}
