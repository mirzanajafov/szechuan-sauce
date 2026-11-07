import type { ClockInversion, ClockOverrun, Verdict, Violation } from '@szechuan/invariants'
import type { ClockReading } from './samplers.ts'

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

export function mayFallBetween(step: ClockStep, from: number, to: number): boolean {
  const reachMs = (Math.abs(step.byUs) + step.thresholdUs) / 1000
  return step.to + reachMs >= from && step.from - reachMs <= to
}

export interface ExplainedViolation {
  violation: Violation
  steps: ClockStep[]
}

export function stepsExplaining({ clock }: Violation, steps: readonly ClockStep[]): ClockStep[] {
  if (!clock) return []
  return clock.kind === 'inversion' ? stepBetween(clock, steps) : stepsWithin(clock, steps)
}

function stepBetween(inversion: ClockInversion, steps: readonly ClockStep[]): ClockStep[] {
  const due = inversion.atMicros - inversion.byMicros
  const low = Math.min(inversion.atMicros, due)
  const high = Math.max(inversion.atMicros, due)
  const between = steps.find((step) => {
    const slackUs = Math.abs(step.byUs) + step.thresholdUs - Math.abs(inversion.byMicros)
    return (
      Math.sign(step.byUs) === Math.sign(inversion.byMicros) &&
      slackUs >= 0 &&
      Math.round(step.from * 1000) <= high + slackUs &&
      Math.round(step.to * 1000) >= low - slackUs
    )
  })
  return between ? [between] : []
}

function stepsWithin(overrun: ClockOverrun, steps: readonly ClockStep[]): ClockStep[] {
  const within: ClockStep[] = []
  let reachUs = 0
  for (const step of steps.toReversed()) {
    const earliestUs = overrun.atMicros - overrun.withinMs * 1000 - reachUs
    if (step.byUs > 0 && Math.round(step.from * 1000) <= overrun.atMicros && Math.round(step.to * 1000) >= earliestUs) {
      within.unshift(step)
      reachUs += step.byUs + step.thresholdUs
    }
  }
  return reachUs >= overrun.byMicros ? within : []
}

export function explainedBySteps({ violations }: Verdict, steps: readonly ClockStep[]): ExplainedViolation[] {
  return violations.flatMap((violation) => {
    const explaining = stepsExplaining(violation, steps)
    return explaining.length > 0 ? [{ violation, steps: explaining }] : []
  })
}
