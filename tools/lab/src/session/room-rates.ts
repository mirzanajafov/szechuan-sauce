import { fields } from '@szechuan/contracts'
import { type LabApproach, type Plan, sharesCapacity } from '../runs.ts'
import { defaultDatabaseConnections } from '../system.ts'
import { firstThatStood, pastSession, servesAsReference } from './rules.ts'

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

function sustainedStep(summary: unknown, approach: LabApproach): number {
  const capacities = fields(summary)?.capacities
  const line = (Array.isArray(capacities) ? capacities : [])
    .map((entry) => fields(entry) ?? {})
    .find((entry) => entry.approach === approach && entry.databaseConnections === defaultDatabaseConnections)
  if (!line) throw new Error(`a session of ${capacityLender} that stood has no ${approach} line on ${String(defaultDatabaseConnections)} connections`)
  return typeof line.sustained === 'number' ? line.sustained : 0
}

function measuredCapacities(approachesInRoom: readonly LabApproach[], lenderSummaries: readonly unknown[]): RoomCapacities {
  const stood = lenderSummaries.filter((summary) => servesAsReference(pastSession(summary)))
  if (stood.length < lenderSessions) {
    throw new Error(
      `a room session needs all ${String(lenderSessions)} of ${capacityLender}'s sessions to have stood untraced, and ${String(stood.length)} have`,
    )
  }
  return new Map(approachesInRoom.map((approach) => [approach, median(stood.map((summary) => sustainedStep(summary, capacitySource(approach))))]))
}

function recordedCapacities(approachesInRoom: readonly LabApproach[], value: unknown): RoomCapacities | undefined {
  const recorded = fields(value)
  const entries = approachesInRoom.map((approach) => [approach, recorded?.[approach]] as const)
  if (entries.some(([, capacity]) => typeof capacity !== 'number')) return undefined
  return new Map(entries.map(([approach, capacity]) => [approach, Number(capacity)]))
}

export function roomApproaches(plans: readonly Plan[]): LabApproach[] {
  return [...new Set(plans.filter(sharesCapacity).map(({ approach }) => approach))]
}

export function heldCapacities(
  series: string,
  approachesInRoom: readonly LabApproach[],
  ownSummaries: readonly unknown[],
  lenderSummaries: readonly unknown[],
): HeldCapacities {
  const own = ownSummaries.map(pastSession)
  const first = firstThatStood(own)
  if (!first) return { from: `${capacityLender}'s sessions that stood`, capacities: measuredCapacities(approachesInRoom, lenderSummaries) }
  const from = `${series}'s first session that stood (session ${String(first.session)}, epoch ${String(first.epoch)})`
  const capacities = recordedCapacities(approachesInRoom, fields(ownSummaries[own.indexOf(first)])?.roomCapacities)
  if (!capacities) throw new Error(`${from} recorded no room capacities`)
  return { from, capacities }
}

export function roomCells(plans: readonly Plan[], held: HeldCapacities | undefined): { cells: Plan[]; leftOut: string[] } {
  if (!held) return { cells: [...plans], leftOut: [] }
  const without = new Set([...held.capacities].flatMap(([approach, capacity]) => (capacity === 0 ? [approach] : [])))
  return {
    cells: plans.filter((plan) => !(sharesCapacity(plan) && without.has(plan.approach))),
    leftOut: [...without].map((approach) => `${approach} runs no room cell, since its capacity from ${held.from} is 0`),
  }
}

export function withAdmissionRate(plan: Plan, capacities: RoomCapacities): Plan {
  if (!sharesCapacity(plan)) return plan
  const capacity = capacities.get(plan.approach)
  if (capacity === undefined) throw new Error(`there is no room capacity for ${plan.approach}`)
  return { ...plan, admissionRate: Math.round(plan.admissionShare * capacity) }
}
