import { describe, expect, it } from 'vitest'
import { checkEndState, type FinalState } from '../src/end-state.ts'
import type { QueuedRequest } from '../src/model.ts'
import { aDrop, aRequest, aReservation, at, microsAt } from './stream.ts'

function finalState(overrides: Partial<FinalState>): FinalState {
  return { drop: aDrop(), readAt: at(5), available: 0, reservations: [aReservation('a'), aReservation('b')], payments: [], requests: [], ...overrides }
}

describe('the end state', () => {
  it('passes a sold-out drop and counts what was left unsold', () => {
    expect(checkEndState(finalState({}))).toEqual({ violations: [], taken: 2, unsold: 0, stuck: 0, longestOverdueMs: 0 })
    expect(checkEndState(finalState({ available: 1, reservations: [aReservation('a')] }))).toMatchObject({ violations: [], unsold: 1 })
  })

  it('reports units that are neither available nor taken as stuck', () => {
    const endState = checkEndState(finalState({ available: 0, reservations: [aReservation('a')] }))

    expect(endState.stuck).toBe(1)
    expect(endState.violations.map((violation) => violation.invariant)).toEqual(['I2'])
  })

  it('catches a counter approach whose drop has no counter row', () => {
    expect(checkEndState(finalState({ available: null })).violations).toEqual([{ invariant: 'I2', message: 'drop 7 has no counter row' }])
  })

  it('catches two reservations for one account', () => {
    const endState = checkEndState(finalState({ reservations: [aReservation('a'), aReservation('b', { accountId: 'account-a' })] }))

    expect(endState.violations.map((violation) => violation.invariant)).toEqual(['I3'])
  })

  it.each([
    ['holds a taken slot', [1, 2], ["slot 1 is taken but in Redis's free set"]],
    ['misses a free slot', [], ["slot 2 is free but missing from Redis's free set"]],
    ['holds a slot outside 1 to N', [2, 3], ["Redis's free set holds slot 3, outside 1 to 2"]],
  ])('catches a free set that %s', (_, freeSlots, messages) => {
    const endState = checkEndState(
      finalState({ drop: aDrop({ approach: 'redis' }), available: null, reservations: [aReservation('a', { slot: 1 })], freeSlots }),
    )

    expect(endState.violations.map((violation) => violation.message)).toEqual(messages)
  })

  it('counts a slot that is neither free nor taken as stuck under redis, and leaves stuck unknown without the free set', () => {
    const state = finalState({ drop: aDrop({ approach: 'redis', stock: 3 }), available: null, reservations: [aReservation('a', { slot: 1 })] })

    expect(checkEndState({ ...state, freeSlots: [2] })).toMatchObject({ unsold: 1, stuck: 1 })
    expect(checkEndState(state)).toMatchObject({ unsold: 2, stuck: null })
  })

  it('reports how long a hold still held at the end has been past its deadline, as when the sweeper died', () => {
    const endState = checkEndState(finalState({ readAt: at(12.5), reservations: [aReservation('a'), aReservation('b', { expiresAt: at(12) })] }))

    expect(endState.longestOverdueMs).toBe(2500)
  })

  it('catches an order confirmed without a succeeded payment', () => {
    const endState = checkEndState(
      finalState({
        reservations: [aReservation('a', { status: 'confirmed', confirmedAt: at(4) }), aReservation('b', { status: 'confirmed', confirmedAt: at(4) })],
        payments: [
          { reservationId: 'a', status: 'succeeded' },
          { reservationId: 'b', status: 'failed' },
        ],
      }),
    )

    expect(endState.violations.map((violation) => violation.message)).toEqual(['reservation b is confirmed without a succeeded payment'])
  })

  it('catches two succeeded payments for one hold, and a succeeded payment for a hold that is not an order', () => {
    const endState = checkEndState(
      finalState({
        payments: [
          { reservationId: 'a', status: 'succeeded' },
          { reservationId: 'a', status: 'succeeded' },
        ],
      }),
    )

    expect(endState.violations.map((violation) => violation.message)).toEqual([
      "a payment for reservation a succeeded but the reservation isn't confirmed",
      'reservation a has two succeeded payments',
    ])
  })

  it('passes a queue whose every request was decided as its reservations say', () => {
    const requests = [aRequest(1, 'a', 'reserved'), aRequest(2, 'c', 'sold_out')]

    expect(checkEndState(finalState({ drop: aDrop({ approach: 'queue' }), reservations: [aReservation('a')], available: 1, requests })).violations).toEqual([])
  })

  it('passes a queue request decided in the microsecond it was created', () => {
    const requests = [aRequest(1, 'a', 'reserved', { createdAtMicros: microsAt(1) }), aRequest(2, 'c', 'sold_out')]

    expect(checkEndState(finalState({ drop: aDrop({ approach: 'queue' }), reservations: [aReservation('a')], available: 1, requests })).violations).toEqual([])
  })

  it('passes a queue request reserved after a later one was told sold out, as one that arrived first but committed late is', () => {
    const requests = [aRequest(1, 'a', 'reserved', { decidedAtMicros: microsAt(9) }), aRequest(2, 'c', 'sold_out')]

    expect(checkEndState(finalState({ drop: aDrop({ approach: 'queue' }), reservations: [aReservation('a')], available: 1, requests })).violations).toEqual([])
  })

  it('catches a reservation in a queue drop that no reserved request names', () => {
    const requests = [aRequest(1, 'a', 'reserved')]

    expect(checkEndState(finalState({ drop: aDrop({ approach: 'queue' }), requests })).violations).toEqual([
      { invariant: 'I4', message: 'reservation b is named by no reserved request' },
    ])
  })

  it.each<[string, QueuedRequest[], string[]]>([
    ['is still pending', [aRequest(1, 'a', 'reserved'), aRequest(2, 'b', 'reserved'), aRequest(3, 'c', 'pending')], ['request 3 is still pending at the end']],
    [
      "is reserved as another account's reservation",
      [aRequest(1, 'a', 'reserved'), aRequest(2, 'b', 'reserved'), aRequest(3, 'c', 'reserved', { reservationId: 'a' })],
      ['request 3 is reserved as a, which is not a reservation of account account-c'],
    ],
    [
      'told its account sold out while the account has a unit',
      [aRequest(1, 'a', 'reserved'), aRequest(3, 'b', 'sold_out')],
      ['reservation b is named by no reserved request', 'request 3 told account account-b sold out, but it has reservation b'],
    ],
    [
      'is reserved after a request before it was told sold out',
      [aRequest(1, 'a', 'reserved'), aRequest(2, 'c', 'sold_out'), aRequest(3, 'b', 'reserved')],
      ['request 3 was reserved after request 2, which came before it, was told sold out'],
    ],
    [
      'is reserved half a millisecond after a request before it was told sold out',
      [aRequest(1, 'a', 'reserved'), aRequest(2, 'c', 'sold_out'), aRequest(3, 'b', 'reserved', { decidedAtMicros: microsAt(2.0005) })],
      ['request 3 was reserved after request 2, which came before it, was told sold out'],
    ],
    [
      'is reserved after a request before it was told sold out, though a request lower still was told later',
      [
        aRequest(1, 'a', 'reserved'),
        aRequest(2, 'c', 'sold_out', { decidedAtMicros: microsAt(9) }),
        aRequest(3, 'd', 'sold_out'),
        aRequest(4, 'b', 'reserved'),
      ],
      ['request 4 was reserved after request 3, which came before it, was told sold out'],
    ],
  ])('catches a queue request that %s', (_, requests, messages) => {
    const endState = checkEndState(finalState({ drop: aDrop({ approach: 'queue' }), requests }))

    expect(endState.violations.map(({ invariant, message }) => ({ invariant, message }))).toEqual(messages.map((message) => ({ invariant: 'I4', message })))
  })

  it('gives a request reserved after an earlier one was told sold out the two decisions, for a clock step to explain', () => {
    const requests = [aRequest(1, 'a', 'reserved'), aRequest(2, 'c', 'sold_out'), aRequest(3, 'b', 'reserved', { decidedAtMicros: microsAt(2) + 500 })]

    expect(checkEndState(finalState({ drop: aDrop({ approach: 'queue' }), requests })).violations).toEqual([
      {
        invariant: 'I4',
        message: 'request 3 was reserved after request 2, which came before it, was told sold out',
        clock: { kind: 'inversion', atMicros: microsAt(2), byMicros: -500 },
      },
    ])
  })

  it('catches a queue request decided before it was created, with when and by how much, for a clock step to explain', () => {
    const requests = [aRequest(1, 'a', 'reserved', { createdAtMicros: microsAt(1) + 500 }), aRequest(2, 'b', 'reserved')]

    expect(checkEndState(finalState({ drop: aDrop({ approach: 'queue' }), requests })).violations).toEqual([
      { invariant: 'I4', message: 'request 1 was decided before it was created', clock: { kind: 'inversion', atMicros: microsAt(1), byMicros: -500 } },
    ])
  })
})
