import { describe, expect, it } from 'vitest'
import { checkEndState, type FinalState } from '../src/end-state.ts'
import { aDrop, aReservation } from './stream.ts'

function finalState(overrides: Partial<FinalState>): FinalState {
  return { drop: aDrop(), available: 0, reservations: [aReservation('a'), aReservation('b')], payments: [], ...overrides }
}

describe('the end state', () => {
  it('passes a sold-out drop and counts what was left unsold', () => {
    expect(checkEndState(finalState({}))).toEqual({ violations: [], taken: 2, unsold: 0, stuck: 0 })
    expect(checkEndState(finalState({ available: 1, reservations: [aReservation('a')] }))).toMatchObject({ violations: [], unsold: 1 })
  })

  it('reports units that are neither available nor taken as stuck', () => {
    const result = checkEndState(finalState({ available: 0, reservations: [aReservation('a')] }))

    expect(result.stuck).toBe(1)
    expect(result.violations.map((violation) => violation.invariant)).toEqual(['I2'])
  })

  it('catches two reservations for one account', () => {
    const result = checkEndState(finalState({ reservations: [aReservation('a'), aReservation('b', { accountId: 'account-a' })] }))

    expect(result.violations.map((violation) => violation.invariant)).toEqual(['I3'])
  })

  it.each([
    ['holds a taken slot', [1, 2], ["slot 1 is taken but in Redis's free set"]],
    ['misses a free slot', [], ['1 units neither available nor taken at the end', "slot 2 is free but missing from Redis's free set"]],
    ['holds a slot outside 1 to N', [2, 3], ["Redis's free set holds slot 3, outside 1 to 2"]],
  ])('catches a free set that %s', (_, freeSlots, messages) => {
    const result = checkEndState(finalState({ drop: aDrop({ approach: 'redis' }), available: null, reservations: [aReservation('a', { slot: 1 })], freeSlots }))

    expect(result.violations.map((violation) => violation.message)).toEqual(messages)
  })

  it('counts a slot that is neither free nor taken as stuck under redis, and leaves stuck unknown without the free set', () => {
    const state = finalState({ drop: aDrop({ approach: 'redis', stock: 3 }), available: null, reservations: [aReservation('a', { slot: 1 })] })

    expect(checkEndState({ ...state, freeSlots: [2] })).toMatchObject({ unsold: 1, stuck: 1 })
    expect(checkEndState(state)).toMatchObject({ unsold: 2, stuck: null })
  })

  it('catches two succeeded payments for one hold, and a succeeded payment for a hold that is not an order', () => {
    const result = checkEndState(
      finalState({
        payments: [
          { reservationId: 'a', status: 'succeeded' },
          { reservationId: 'a', status: 'succeeded' },
        ],
      }),
    )

    expect(result.violations.map((violation) => violation.message)).toEqual([
      "a payment for reservation a succeeded but the reservation isn't confirmed",
      'reservation a has two succeeded payments',
      "a payment for reservation a succeeded but the reservation isn't confirmed",
    ])
  })
})
