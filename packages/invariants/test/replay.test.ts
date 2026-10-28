import { describe, expect, it } from 'vitest'
import { replay } from '../src/replay.ts'
import { aDrop, aReservation, at, committed, counter, inserted, updated } from './stream.ts'

const invariantsOf = (result: ReturnType<typeof replay>) => result.violations.map((violation) => violation.invariant)

describe('replaying the stream in commit order', () => {
  it('passes a clean sale and reports when the last unit was taken', () => {
    const result = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(2, counter(0), inserted(aReservation('b'))),
      committed(3, updated(aReservation('a', { status: 'confirmed', confirmedAt: at(3) }))),
    ])

    expect(result.violations).toEqual([])
    expect(result.soldOutAt).toEqual(at(2))
    expect(result.maxTaken).toBe(2)
  })

  it('catches an oversell that lasts one commit and is undone two commits later, which no end-state check could see', () => {
    const result = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(2, counter(0), inserted(aReservation('b'))),
      committed(3, inserted(aReservation('c'))),
      committed(4, counter(1), updated(aReservation('b', { status: 'cancelled', releasedAt: at(4) }))),
      committed(5, updated(aReservation('c', { status: 'cancelled', releasedAt: at(5) }))),
    ])

    expect(invariantsOf(result)).toContain('I1')
    expect(result.maxTaken).toBe(3)
  })

  it('catches a lost update on the counter', () => {
    const result = replay(aDrop(), [committed(1, counter(1), inserted(aReservation('a'))), committed(2, counter(1), inserted(aReservation('b')))])

    expect(invariantsOf(result)).toEqual(['I2'])
  })

  it('catches a unit given back twice', () => {
    const result = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(11, counter(2), updated(aReservation('a', { status: 'expired', releasedAt: at(11) }))),
      committed(12, counter(3)),
    ])

    expect(invariantsOf(result)).toEqual(['I2'])
  })

  it.each([
    ['a confirm at its deadline', aReservation('a', { status: 'confirmed', confirmedAt: at(10) })],
    ['a hold expired before its deadline', aReservation('a', { status: 'expired', releasedAt: at(9) })],
  ])('catches %s', (_, next) => {
    const result = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(9, counter(next.status === 'expired' ? 2 : 1), updated(next)),
    ])

    expect(invariantsOf(result)).toEqual(['I4'])
  })

  it('catches an order that changes state again', () => {
    const result = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(2, updated(aReservation('a', { status: 'confirmed', confirmedAt: at(2) }))),
      committed(11, counter(2), updated(aReservation('a', { status: 'expired', confirmedAt: at(2), releasedAt: at(11) }))),
    ])

    expect(invariantsOf(result)).toEqual(['I4'])
  })

  it('catches two live reservations sharing a slot, and a redis reservation without one', () => {
    const result = replay(aDrop({ approach: 'redis' }), [
      committed(1, inserted(aReservation('a', { slot: 1 }))),
      committed(2, inserted(aReservation('b', { slot: 1 }))),
      committed(3, inserted(aReservation('c', { slot: null }))),
    ])

    expect(result.violations.map((violation) => violation.message)).toEqual([
      'slot 1 is held twice, the second time by reservation b',
      'redis reservation c holds no slot',
      expect.stringMatching(/^3 units taken of 2 after transaction/),
    ])
  })

  it('reports holds committed before the start or after the end', () => {
    const result = replay(aDrop({ stock: 5 }), [
      committed(-1, counter(4), inserted(aReservation('a'))),
      committed(128, counter(3), inserted(aReservation('b'))),
    ])

    expect(invariantsOf(result)).toEqual(['schedule', 'schedule'])
  })

  it('ignores other drops in the same stream', () => {
    const result = replay(aDrop(), [
      committed(1, counter(0, 8), inserted(aReservation('x'), 8), inserted(aReservation('y'), 8), inserted(aReservation('z'), 8)),
    ])

    expect(result.violations).toEqual([])
    expect(result.maxTaken).toBe(0)
  })
})
