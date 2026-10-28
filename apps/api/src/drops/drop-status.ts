import { apiStatementTimeoutMs, connectionWaitMs } from '../config.ts'

export const longestPurchaseMs = connectionWaitMs + apiStatementTimeoutMs

export type Approach = 'naive' | 'update' | 'for_update' | 'optimistic' | 'redis' | 'queue'

export type DropStatus = 'scheduled' | 'open' | 'selling' | 'sold_out' | 'ended' | 'settled'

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
}

export function nextStatus(drop: LifecycleFacts): DropStatus {
  switch (drop.status) {
    case 'settled':
      return 'settled'
    case 'ended':
      return drop.hasLiveHolds || drop.approach === 'redis' || drop.now.getTime() < (drop.endedAt ?? drop.endsAt).getTime() + longestPurchaseMs
        ? 'ended'
        : 'settled'
    default:
      if (drop.now.getTime() < drop.startsAt.getTime()) return drop.room && drop.now.getTime() >= drop.opensAt.getTime() ? 'open' : 'scheduled'
      if (drop.now.getTime() >= drop.endsAt.getTime()) return 'ended'
      if (drop.hasAvailable) return 'selling'
      return drop.hasLiveHolds ? 'sold_out' : 'ended'
  }
}
