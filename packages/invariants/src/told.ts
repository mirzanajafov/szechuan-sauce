import type { Reservation, Violation } from './model.ts'

export interface ToldHold {
  accountId: string
  idempotencyKey: string
  reservationId: string
  expiresAt: Date
  heardLate: boolean
}

export interface Told {
  holds: readonly ToldHold[]
  orders: readonly string[]
}

export interface ToldCheck {
  violations: Violation[]
  unknownOutcomes: number
}

export function checkTold(told: Told, reservations: readonly Reservation[]): ToldCheck {
  const violations: Violation[] = []
  const byId = new Map(reservations.map((reservation) => [reservation.id, reservation]))

  const namedByKey = new Map<string, Set<string>>()
  for (const hold of told.holds) {
    const key = `${hold.accountId} ${hold.idempotencyKey}`
    const named = namedByKey.get(key) ?? new Set<string>()
    if (!named.has(hold.reservationId) && named.size > 0) {
      violations.push({
        invariant: 'I3',
        message: `key ${hold.idempotencyKey} of account ${hold.accountId} named reservations ${[...named].join(', ')} and ${hold.reservationId}`,
      })
    }
    namedByKey.set(key, named.add(hold.reservationId))

    const reservation = byId.get(hold.reservationId)
    if (!reservation) violations.push({ invariant: 'I4', message: `told hold ${hold.reservationId} is not in Postgres` })
    else if (reservation.accountId !== hold.accountId || reservation.idempotencyKey !== hold.idempotencyKey) {
      violations.push({
        invariant: 'I4',
        message: `told hold ${hold.reservationId} belongs to account ${reservation.accountId} with key ${reservation.idempotencyKey} in Postgres`,
      })
    } else if (reservation.expiresAt.getTime() !== hold.expiresAt.getTime()) {
      violations.push({
        invariant: 'I4',
        message: `told hold ${hold.reservationId} expires at ${hold.expiresAt.toISOString()}, Postgres says ${reservation.expiresAt.toISOString()}`,
      })
    }
  }

  for (const order of told.orders) {
    const status = byId.get(order)?.status
    if (status !== 'confirmed') violations.push({ invariant: 'I4', message: `told order ${order} is ${status ?? 'not in Postgres'}` })
  }

  const heardInTime = new Set(told.holds.filter((hold) => !hold.heardLate).map((hold) => hold.reservationId))
  const unknownOutcomes = reservations.filter((reservation) => !heardInTime.has(reservation.id)).length
  return { violations, unknownOutcomes }
}
