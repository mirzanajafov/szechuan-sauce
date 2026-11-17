import { fields } from '@szechuan/loadgen'
import { approaches, type LabApproach, type Plan } from '../runs.ts'
import { defaultDatabaseConnections } from '../system.ts'

export type RoomCapacities = ReadonlyMap<LabApproach, number>

export interface HeldCapacities {
  from: string
  capacities: RoomCapacities
}

export const capacityLender = 'e1a-all'

const capacitySource = (approach: LabApproach): LabApproach => (approach === 'naive' ? 'update' : approach)

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

function stoodInOrder(summaries: readonly unknown[]): Record<string, unknown>[] {
  return summaries
    .map((summary) => fields(summary) ?? {})
    .filter((summary) => summary.runAgain === false)
    .toSorted((a, b) => Number(a.session) - Number(b.session))
}

function measuredCapacities(lenderSummaries: readonly unknown[]): RoomCapacities {
  const stood = stoodInOrder(lenderSummaries)
  if (stood.length === 0) throw new Error(`a room session needs ${capacityLender}'s capacities, and ${capacityLender} has no session that stood`)
  const sustained = new Map<string, number[]>()
  for (const summary of stood) {
    for (const line of Array.isArray(summary.capacities) ? summary.capacities : []) {
      const { approach, databaseConnections, sustained: rate } = fields(line) ?? {}
      if (typeof approach !== 'string' || databaseConnections !== defaultDatabaseConnections || typeof rate !== 'number') continue
      sustained.set(approach, [...(sustained.get(approach) ?? []), rate])
    }
  }
  const missing = approaches.filter((approach) => !sustained.has(capacitySource(approach)))
  if (missing.length > 0) throw new Error(`${capacityLender}'s sessions that stood have no sustained step for ${missing.join(', ')}`)
  return new Map(approaches.map((approach) => [approach, median(sustained.get(capacitySource(approach)) ?? [])]))
}

function recordedCapacities(value: unknown): RoomCapacities | undefined {
  const recorded = fields(value)
  const entries = approaches.map((approach) => [approach, recorded?.[approach]] as const)
  if (entries.some(([, capacity]) => typeof capacity !== 'number')) return undefined
  return new Map(entries.map(([approach, capacity]) => [approach, Number(capacity)]))
}

export function heldCapacities(series: string, ownSummaries: readonly unknown[], lenderSummaries: readonly unknown[]): HeldCapacities {
  const [first] = stoodInOrder(ownSummaries)
  if (!first) return { from: `${capacityLender}'s sessions that stood`, capacities: measuredCapacities(lenderSummaries) }
  const capacities = recordedCapacities(first.roomCapacities)
  if (!capacities) throw new Error(`${series}'s first session that stood recorded no room capacities`)
  return { from: `${series}'s first session that stood`, capacities }
}

export function withAdmissionRate(plan: Plan, capacities: RoomCapacities): Plan {
  if (plan.kind !== 'drop' || plan.admissionShare === undefined) return plan
  const capacity = capacities.get(plan.approach)
  if (capacity === undefined) throw new Error(`there is no room capacity for ${plan.approach}`)
  return { ...plan, admissionRate: Math.round(plan.admissionShare * capacity) }
}
