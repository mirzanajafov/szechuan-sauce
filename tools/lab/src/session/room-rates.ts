import { fields } from '@szechuan/loadgen'
import { approaches, type LabApproach, type Plan, sharesCapacity } from '../runs.ts'
import { defaultDatabaseConnections } from '../system.ts'
import { firstThatStood, pastSession } from './rules.ts'

export type RoomCapacities = ReadonlyMap<LabApproach, number>

export interface HeldCapacities {
  from: string
  capacities: RoomCapacities
}

export const capacityLender = 'e1a-all'
const lenderSessions = 3

const capacitySource = (approach: LabApproach): LabApproach => (approach === 'naive' ? 'update' : approach)

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

function sustainedSteps(summary: unknown, approach: LabApproach): number | undefined {
  const capacities = fields(summary)?.capacities
  const line = (Array.isArray(capacities) ? capacities : [])
    .map((entry) => fields(entry) ?? {})
    .find((entry) => entry.approach === approach && entry.databaseConnections === defaultDatabaseConnections)
  return typeof line?.sustained === 'number' ? line.sustained : undefined
}

function measuredCapacities(lenderSummaries: readonly unknown[]): RoomCapacities {
  const stood = lenderSummaries.filter((summary) => pastSession(summary).stood)
  if (stood.length < lenderSessions) {
    throw new Error(`a room session needs all ${String(lenderSessions)} of ${capacityLender}'s sessions to have stood, and ${String(stood.length)} have`)
  }
  const steps = approaches.map((approach) => [approach, stood.map((summary) => sustainedSteps(summary, capacitySource(approach)))] as const)
  const missing = steps.filter(([, sustained]) => sustained.some((step) => step === undefined)).map(([approach]) => approach)
  if (missing.length > 0) throw new Error(`a session of ${capacityLender} that stood has no sustained step for ${missing.join(', ')}`)
  return new Map(steps.map(([approach, sustained]) => [approach, median(sustained.flatMap((step) => step ?? []))]))
}

function recordedCapacities(value: unknown): RoomCapacities | undefined {
  const recorded = fields(value)
  const entries = approaches.map((approach) => [approach, recorded?.[approach]] as const)
  if (entries.some(([, capacity]) => typeof capacity !== 'number')) return undefined
  return new Map(entries.map(([approach, capacity]) => [approach, Number(capacity)]))
}

export function heldCapacities(series: string, ownSummaries: readonly unknown[], lenderSummaries: readonly unknown[]): HeldCapacities {
  const own = ownSummaries.map(pastSession)
  const first = firstThatStood(own)
  if (!first) return { from: `${capacityLender}'s sessions that stood`, capacities: measuredCapacities(lenderSummaries) }
  const capacities = recordedCapacities(fields(ownSummaries[own.indexOf(first)])?.roomCapacities)
  if (!capacities) throw new Error(`${series}'s first session that stood recorded no room capacities`)
  return { from: `${series}'s first session that stood`, capacities }
}

export function withAdmissionRate(plan: Plan, capacities: RoomCapacities): Plan {
  if (!sharesCapacity(plan)) return plan
  const capacity = capacities.get(plan.approach)
  if (capacity === undefined) throw new Error(`there is no room capacity for ${plan.approach}`)
  return { ...plan, admissionRate: Math.round(plan.admissionShare * capacity) }
}
