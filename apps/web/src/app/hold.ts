import type { DemoDrop, ReservationView } from '@szechuan/contracts'

export function holdIsOver(reservation: ReservationView, drop: DemoDrop, now: number | undefined): boolean {
  return drop.status === 'settled' || (now !== undefined && now >= Date.parse(reservation.expiresAt))
}
