import type { ReservationView } from '@szechuan/contracts'
import type { Reservation } from './reservations.repository.ts'

export function view(reservation: Reservation): ReservationView {
  return {
    id: reservation.id,
    status: reservation.status,
    idempotencyKey: reservation.idempotencyKey,
    expiresAt: reservation.expiresAt.toISOString(),
    confirmedAt: reservation.confirmedAt?.toISOString() ?? null,
  }
}
