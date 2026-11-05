import { describe, expect, it } from 'vitest'
import { checkTold, type ToldHold } from '../src/told.ts'
import { aReservation, at } from './stream.ts'

const hold = (reservationId: string, overrides: Partial<ToldHold> = {}): ToldHold => ({
  accountId: `account-${reservationId}`,
  idempotencyKey: `key-${reservationId}`,
  reservationId,
  expiresAt: at(10),
  heardLate: false,
  ...overrides,
})

describe('what buyers were told against Postgres', () => {
  it('passes promises that Postgres keeps, and counts holds nobody heard about as unknown outcomes', () => {
    const toldCheck = checkTold({ holds: [hold('a')], orders: ['a'] }, [aReservation('a', { status: 'confirmed', confirmedAt: at(3) }), aReservation('b')])

    expect(toldCheck).toEqual({ violations: [], unknownOutcomes: 1 })
  })

  it('checks a hold a buyer heard only late like one heard in time, and still counts its reservation as an outcome nobody heard in time', () => {
    const toldCheck = checkTold({ holds: [hold('a', { heardLate: true }), hold('x', { heardLate: true })], orders: [] }, [aReservation('a'), aReservation('b')])

    expect(toldCheck).toEqual({ violations: [{ invariant: 'I4', message: 'told hold x is not in Postgres' }], unknownOutcomes: 2 })
  })

  it('counts a reservation heard late and then again in time, on a retry, as heard', () => {
    const toldCheck = checkTold({ holds: [hold('a', { heardLate: true }), hold('a')], orders: [] }, [aReservation('a'), aReservation('b')])

    expect(toldCheck).toEqual({ violations: [], unknownOutcomes: 1 })
  })

  it('catches one key naming two reservations', () => {
    const toldCheck = checkTold({ holds: [hold('a'), hold('b', { accountId: 'account-a', idempotencyKey: 'key-a' })], orders: [] }, [
      aReservation('a'),
      aReservation('b', { accountId: 'account-a', idempotencyKey: 'key-a' }),
    ])

    expect(toldCheck.violations.map((violation) => violation.invariant)).toEqual(['I3'])
  })

  it('reports a key that named a second reservation once, however often the buyer was told either', () => {
    const toldCheck = checkTold({ holds: [hold('a'), hold('b', { idempotencyKey: 'key-a', accountId: 'account-a' }), hold('a')], orders: [] }, [
      aReservation('a'),
      aReservation('b'),
    ])

    expect(toldCheck.violations.filter((violation) => violation.invariant === 'I3')).toHaveLength(1)
  })

  it.each([
    ['a hold that is not in Postgres', { holds: [hold('x')], orders: [] }, 'told hold x is not in Postgres'],
    [
      'a hold with another deadline',
      { holds: [hold('a', { expiresAt: at(12) })], orders: [] },
      'told hold a expires at 2026-10-28T12:00:12.000Z, Postgres says 2026-10-28T12:00:10.000Z',
    ],
    ['an order that expired in Postgres', { holds: [hold('a')], orders: ['a'] }, 'told order a is expired'],
    [
      "another account's hold",
      { holds: [hold('a', { accountId: 'account-b' })], orders: [] },
      'told hold a belongs to account account-a with key key-a in Postgres',
    ],
  ])('catches %s', (_, told, message) => {
    const toldCheck = checkTold(told, [aReservation('a', { status: 'expired', releasedAt: at(11) })])

    expect(toldCheck.violations.map((violation) => violation.message)).toEqual([message])
  })
})
