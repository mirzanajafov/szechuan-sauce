export const longestPurchaseMs = 7000

export type Approach = 'naive' | 'update' | 'for_update' | 'optimistic' | 'redis' | 'queue'

export type DropStatus = 'scheduled' | 'open' | 'selling' | 'sold_out' | 'ended' | 'settled'

export interface LifecycleFacts {
  status: DropStatus
  approach: Approach
  room: boolean
  opensAt: Date
  startsAt: Date
  endsAt: Date
  now: Date
  hasAvailable: boolean
  hasLiveHolds: boolean
}

export function nextStatus(drop: LifecycleFacts): DropStatus {
  switch (drop.status) {
    case 'settled':
      return 'settled'
    case 'ended':
      return drop.hasLiveHolds || drop.approach === 'redis' || drop.now.getTime() < drop.endsAt.getTime() + longestPurchaseMs ? 'ended' : 'settled'
    default:
      if (drop.now < drop.startsAt) return drop.room && drop.now >= drop.opensAt ? 'open' : 'scheduled'
      if (drop.now >= drop.endsAt) return 'ended'
      if (drop.hasAvailable) return 'selling'
      return drop.hasLiveHolds ? 'sold_out' : 'ended'
  }
}
