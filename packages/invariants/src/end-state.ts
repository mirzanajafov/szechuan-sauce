import { type DropFacts, isLive, microsecondStampUs, type PaymentStatus, type QueuedRequest, type Reservation, type Violation } from './model.ts'

export interface Payment {
  reservationId: string
  status: PaymentStatus
}

export interface FinalState {
  drop: DropFacts
  readAt: Date
  available: number | null
  reservations: readonly Reservation[]
  payments: readonly Payment[]
  requests: readonly QueuedRequest[]
  freeSlots?: readonly number[]
}

export interface EndState {
  violations: Violation[]
  taken: number
  unsold: number
  stuck: number | null
  longestOverdueMs: number
}

export function checkEndState(state: FinalState): EndState {
  const { drop } = state
  const violations: Violation[] = []
  const live = state.reservations.filter((reservation) => isLive(reservation.status))
  const taken = live.length
  if (taken > drop.stock) violations.push({ invariant: 'I1', message: `${String(taken)} units taken of ${String(drop.stock)} at the end` })
  if (drop.approach !== 'redis' && state.available === null) violations.push({ invariant: 'I2', message: `drop ${String(drop.id)} has no counter row` })

  const liveSlots = new Set(live.flatMap((reservation) => (reservation.slot === null ? [] : [reservation.slot])))
  const unsold =
    state.available ??
    (state.freeSlots ? new Set(state.freeSlots.filter((slot) => slot >= 1 && slot <= drop.stock && !liveSlots.has(slot))).size : drop.stock - taken)
  const stuck = state.available !== null || state.freeSlots ? drop.stock - unsold - taken : null
  if (stuck !== null && stuck !== 0 && drop.approach !== 'redis') {
    violations.push({
      invariant: 'I2',
      message: `available ${String(unsold)} and taken ${String(taken)} add up to ${String(unsold + taken)}, not ${String(drop.stock)}, at the end`,
    })
  }

  const accounts = new Set<string>()
  for (const reservation of state.reservations) {
    if (accounts.has(reservation.accountId)) violations.push({ invariant: 'I3', message: `account ${reservation.accountId} has two reservations` })
    accounts.add(reservation.accountId)
  }

  if (drop.approach === 'redis') violations.push(...checkSlots(drop, liveSlots, state.freeSlots))
  violations.push(...checkPayments(state.reservations, state.payments))
  violations.push(...checkRequests(drop, state.requests, state.reservations))
  const longestOverdueMs = state.reservations.reduce(
    (longest, reservation) => (reservation.status === 'held' ? Math.max(longest, state.readAt.getTime() - reservation.expiresAt.getTime()) : longest),
    0,
  )
  return { violations, taken, unsold, stuck, longestOverdueMs }
}

function checkSlots(drop: DropFacts, liveSlots: ReadonlySet<number>, freeSlots?: readonly number[]): Violation[] {
  const violations: Violation[] = []
  if (freeSlots) {
    const free = new Set(freeSlots)
    for (let slot = 1; slot <= drop.stock; slot += 1) {
      if (liveSlots.has(slot) && free.has(slot)) violations.push({ invariant: 'I2', message: `slot ${String(slot)} is taken but in Redis's free set` })
      if (!liveSlots.has(slot) && !free.has(slot))
        violations.push({ invariant: 'I2', message: `slot ${String(slot)} is free but missing from Redis's free set` })
    }
    for (const slot of free) {
      if (slot < 1 || slot > drop.stock)
        violations.push({ invariant: 'I2', message: `Redis's free set holds slot ${String(slot)}, outside 1 to ${String(drop.stock)}` })
    }
  }
  return violations
}

function checkPayments(reservations: readonly Reservation[], payments: readonly Payment[]): Violation[] {
  const violations: Violation[] = []
  const statusOf = new Map(reservations.map((reservation) => [reservation.id, reservation.status]))
  const succeeded = new Set<string>()
  for (const payment of payments) {
    if (payment.status !== 'succeeded') continue
    if (succeeded.has(payment.reservationId)) {
      violations.push({ invariant: 'I4', message: `reservation ${payment.reservationId} has two succeeded payments` })
      continue
    }
    succeeded.add(payment.reservationId)
    if (statusOf.get(payment.reservationId) !== 'confirmed') {
      violations.push({ invariant: 'I4', message: `a payment for reservation ${payment.reservationId} succeeded but the reservation isn't confirmed` })
    }
  }
  for (const reservation of reservations) {
    if (reservation.status === 'confirmed' && !succeeded.has(reservation.id)) {
      violations.push({ invariant: 'I4', message: `reservation ${reservation.id} is confirmed without a succeeded payment` })
    }
  }
  return violations
}

function checkRequests(drop: DropFacts, requests: readonly QueuedRequest[], reservations: readonly Reservation[]): Violation[] {
  const reservationOf = new Map(reservations.map((reservation) => [reservation.accountId, reservation]))
  const violations: Violation[] = []
  if (drop.approach === 'queue') {
    const named = new Set(requests.flatMap((request) => (request.status === 'reserved' && request.reservationId !== null ? [request.reservationId] : [])))
    for (const reservation of reservations) {
      if (!named.has(reservation.id)) violations.push({ invariant: 'I4', message: `reservation ${reservation.id} is named by no reserved request` })
    }
    violations.push(...reservedPastTheLine(requests))
  }
  for (const request of requests) {
    const reservation = reservationOf.get(request.accountId)
    if (request.status === 'pending') violations.push({ invariant: 'I4', message: `request ${String(request.id)} is still pending at the end` })
    if (request.decidedAtMicros !== null && request.decidedAtMicros < request.createdAtMicros) {
      violations.push({
        invariant: 'I4',
        message: `request ${String(request.id)} was decided before it was created`,
        clockCauses: [
          {
            kind: 'inversion',
            atMicros: request.decidedAtMicros,
            byMicros: request.decidedAtMicros - request.createdAtMicros,
            resolutionUs: microsecondStampUs,
          },
        ],
      })
    }
    if (request.status === 'reserved' && reservation?.id !== request.reservationId) {
      violations.push({
        invariant: 'I4',
        message: `request ${String(request.id)} is reserved as ${request.reservationId ?? 'nothing'}, which is not a reservation of account ${request.accountId}`,
      })
    }
    if (request.status === 'sold_out' && reservation) {
      violations.push({
        invariant: 'I4',
        message: `request ${String(request.id)} told account ${request.accountId} sold out, but it has reservation ${reservation.id}`,
      })
    }
  }
  return violations
}

function reservedPastTheLine(requests: readonly QueuedRequest[]): Violation[] {
  const violations: Violation[] = []
  let firstToldSoldOut: { id: number; at: number } | undefined
  for (const { id, status, decidedAtMicros } of [...requests].sort((a, b) => a.id - b.id)) {
    if (decidedAtMicros === null) continue
    if (status === 'reserved' && firstToldSoldOut && decidedAtMicros > firstToldSoldOut.at) {
      violations.push({
        invariant: 'I4',
        message: `request ${String(id)} was reserved after request ${String(firstToldSoldOut.id)}, which came before it, was told sold out`,
        clockCauses: [{ kind: 'inversion', atMicros: firstToldSoldOut.at, byMicros: firstToldSoldOut.at - decidedAtMicros, resolutionUs: microsecondStampUs }],
      })
    }
    if (status === 'sold_out' && (!firstToldSoldOut || decidedAtMicros < firstToldSoldOut.at)) firstToldSoldOut = { id, at: decidedAtMicros }
  }
  return violations
}
