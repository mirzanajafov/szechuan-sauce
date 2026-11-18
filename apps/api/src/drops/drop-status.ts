import type { Approach, DropStatus } from '@szechuan/contracts'
import { longestPurchaseMs } from '../config.ts'

export type { Approach, DropStatus }

const approaches: Record<Approach, true> = { naive: true, update: true, for_update: true, optimistic: true, redis: true, queue: true }

const dropStatuses: Record<DropStatus, true> = { scheduled: true, open: true, selling: true, sold_out: true, ended: true, settled: true }

export const approachNames: readonly string[] = Object.keys(approaches)

export const isApproach = (value: unknown): value is Approach => typeof value === 'string' && Object.hasOwn(approaches, value)

export const isDropStatus = (value: unknown): value is DropStatus => typeof value === 'string' && Object.hasOwn(dropStatuses, value)

export interface LifecycleFacts {
  status: DropStatus
  approach: Approach
  room: boolean
  opensAt: Date
  startsAt: Date
  endsAt: Date
  endedAt: Date | null
  now: Date
  hasAvailable: boolean
  hasLiveHolds: boolean
  hasPendingRequests: boolean
}

export function holdsMayStillCommit(drop: Pick<LifecycleFacts, 'now' | 'endedAt' | 'endsAt'>): boolean {
  return drop.now.getTime() < (drop.endedAt ?? drop.endsAt).getTime() + longestPurchaseMs
}

export function nextStatus(drop: LifecycleFacts): DropStatus {
  switch (drop.status) {
    case 'settled':
      return 'settled'
    case 'ended':
      return drop.hasLiveHolds || drop.hasPendingRequests || drop.approach === 'redis' || holdsMayStillCommit(drop) ? 'ended' : 'settled'
    default:
      if (drop.now.getTime() < drop.startsAt.getTime()) return drop.room && drop.now.getTime() >= drop.opensAt.getTime() ? 'open' : 'scheduled'
      if (drop.now.getTime() >= drop.endsAt.getTime()) return 'ended'
      if (drop.hasAvailable) return 'selling'
      return drop.hasLiveHolds ? 'sold_out' : 'ended'
  }
}
