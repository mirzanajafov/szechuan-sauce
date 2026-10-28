import type { ReservationView } from '@szechuan/contracts'

export function aReservationView(overrides: Partial<ReservationView> = {}): ReservationView {
  return { id: 'r1', status: 'held', idempotencyKey: 'key-1', expiresAt: '2026-10-28T12:00:10.000Z', confirmedAt: null, ...overrides }
}
