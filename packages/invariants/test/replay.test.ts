import { describe, expect, it } from 'vitest'
import { checkStreamAgainstEnd, replay } from '../src/replay.ts'
import { aDrop, aReservation, at, committed, counter, inserted, microsAt, updated, withColumns } from './stream.ts'

const invariantsOf = (replayed: ReturnType<typeof replay>) => replayed.violations.map((violation) => violation.invariant)

describe('replaying the stream in commit order', () => {
  it('passes a clean sale and reports when the last unit was taken', () => {
    const replayed = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(2, counter(0), inserted(aReservation('b'))),
      committed(3, updated(aReservation('a', { status: 'confirmed', confirmedAt: at(3) }))),
    ])

    expect(replayed.violations).toEqual([])
    expect(replayed.soldOutAt).toEqual(at(2))
    expect(replayed.maxTaken).toBe(2)
  })

  it('catches an oversell that lasts one commit and is undone two commits later, which no end-state check could see', () => {
    const replayed = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(2, counter(0), inserted(aReservation('b'))),
      committed(3, inserted(aReservation('c'))),
      committed(4, counter(1), updated(aReservation('b', { status: 'cancelled', releasedAt: at(4) }))),
      committed(5, updated(aReservation('c', { status: 'cancelled', releasedAt: at(5) }))),
    ])

    expect(invariantsOf(replayed)).toContain('I1')
    expect(replayed.maxTaken).toBe(3)
  })

  it('reports every unit taken beyond the stock, also when a release had brought the count back down in between', () => {
    const replayed = replay(aDrop({ stock: 1 }), [
      committed(1, counter(0), inserted(aReservation('a'))),
      committed(2, counter(0), inserted(aReservation('b'))),
      committed(3, counter(0), updated(aReservation('b', { status: 'cancelled', releasedAt: at(3) }))),
      committed(4, counter(0), inserted(aReservation('c'))),
    ])

    expect(replayed.violations.filter((violation) => violation.invariant === 'I1')).toHaveLength(2)
    expect(replayed.maxTaken).toBe(2)
  })

  it('counts a unit handed out beyond the stock in a batch that also gives one back', () => {
    const replayed = replay(aDrop({ stock: 1 }), [
      committed(1, counter(0), inserted(aReservation('a'))),
      committed(2, counter(0), inserted(aReservation('b'))),
      committed(3, updated(aReservation('b', { status: 'cancelled', releasedAt: at(3) })), inserted(aReservation('c'))),
      committed(4, updated(aReservation('a', { status: 'confirmed', confirmedAt: at(4) }))),
    ])

    expect(replayed.violations.filter((violation) => violation.invariant === 'I1')).toHaveLength(2)
  })

  it('reports the longest a hold stayed live past its deadline', () => {
    const replayed = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(2, counter(0), inserted(aReservation('b', { expiresAt: at(11) }))),
      committed(10.3, counter(1), updated(aReservation('a', { status: 'expired', releasedAt: at(10.3) }))),
      committed(11.2, counter(2), updated(aReservation('b', { status: 'expired', expiresAt: at(11), releasedAt: at(11.2) }))),
    ])

    expect(replayed.violations).toEqual([])
    expect(replayed.longestOverdueMs).toBe(300)
  })

  it('catches a lost update on the counter', () => {
    const replayed = replay(aDrop(), [committed(1, counter(1), inserted(aReservation('a'))), committed(2, counter(1), inserted(aReservation('b')))])

    expect(invariantsOf(replayed)).toEqual(['I2'])
  })

  it('catches a unit given back twice', () => {
    const replayed = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(11, counter(2), updated(aReservation('a', { status: 'expired', releasedAt: at(11) }))),
      committed(12, counter(3)),
    ])

    expect(invariantsOf(replayed)).toEqual(['I2'])
  })

  it.each([
    ['a confirm at its deadline', aReservation('a', { status: 'confirmed', confirmedAt: at(10) })],
    ['a hold expired before its deadline', aReservation('a', { status: 'expired', releasedAt: at(9) })],
    ['a hold cancelled at its deadline', aReservation('a', { status: 'cancelled', releasedAt: at(10) })],
  ])('catches %s', (_, next) => {
    const replayed = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(9, counter(next.status === 'confirmed' ? 1 : 2), updated(next)),
    ])

    expect(invariantsOf(replayed)).toEqual(['I4'])
  })

  it.each([
    ['confirmed', aReservation('a', { status: 'confirmed', confirmedAt: at(2) })],
    ['cancelled', aReservation('a', { status: 'cancelled', releasedAt: at(12) })],
  ])('catches a reservation inserted %s instead of held', (status, reservation) => {
    const replayed = replay(aDrop(), [committed(1, counter(1), inserted(reservation))])

    expect(replayed.violations).toContainEqual({ invariant: 'I4', message: `reservation a was inserted ${status}, not held` })
  })

  it('catches an order that changes state again', () => {
    const replayed = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(2, updated(aReservation('a', { status: 'confirmed', confirmedAt: at(2) }))),
      committed(11, counter(2), updated(aReservation('a', { status: 'expired', confirmedAt: at(2), releasedAt: at(11) }))),
    ])

    expect(invariantsOf(replayed)).toEqual(['I4'])
  })

  it('catches two live reservations sharing a slot, and a redis reservation without one', () => {
    const replayed = replay(aDrop({ approach: 'redis' }), [
      committed(1, inserted(aReservation('a', { slot: 1 }))),
      committed(2, inserted(aReservation('b', { slot: 1 }))),
      committed(3, inserted(aReservation('c', { slot: null }))),
    ])

    expect(replayed.violations.map((violation) => violation.message)).toEqual([
      'slot 1 is held twice, the second time by reservation b',
      'redis reservation c holds no slot',
      expect.stringMatching(/^3 units taken of 2 after transaction/),
    ])
  })

  it('keeps a slot held while a second holder of it is still live, so a third holder is caught too', () => {
    const replayed = replay(aDrop({ approach: 'redis', stock: 3 }), [
      committed(1, inserted(aReservation('a', { slot: 1 }))),
      committed(2, inserted(aReservation('b', { slot: 1 }))),
      committed(3, updated(aReservation('a', { slot: 1, status: 'cancelled', releasedAt: at(3) }))),
      committed(4, inserted(aReservation('c', { slot: 1 }))),
    ])

    expect(replayed.violations.map((violation) => violation.message)).toEqual([
      'slot 1 is held twice, the second time by reservation b',
      'slot 1 is held twice, the second time by reservation c',
    ])
    expect(replayed.slotChanges.map((change) => change.live)).toEqual([true])
  })

  it('reports a lost update once, not again with every later commit', () => {
    const replayed = replay(aDrop({ stock: 5 }), [
      committed(1, counter(4), inserted(aReservation('a'))),
      committed(2, counter(4), inserted(aReservation('b'))),
      committed(3, counter(3), inserted(aReservation('c'))),
      committed(4, updated(aReservation('a', { status: 'confirmed', confirmedAt: at(4) }))),
    ])

    expect(invariantsOf(replayed)).toEqual(['I2'])
  })

  it('tells a confirm half a millisecond before the deadline from one half a millisecond after it', () => {
    const held = committed(1, counter(1), inserted(aReservation('a')))
    const confirmAt = (stamp: string) =>
      replay(aDrop(), [held, committed(9, withColumns(updated(aReservation('a', { status: 'confirmed', confirmedAt: at(9) })), { confirmed_at: stamp }))])

    expect(confirmAt('2026-10-28 12:00:09.9995+00').violations).toEqual([])
    expect(invariantsOf(confirmAt('2026-10-28 12:00:10.0004+00'))).toEqual(['I4'])
  })

  it('catches a hold released half a millisecond before its deadline', () => {
    const replayed = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(
        10,
        counter(2),
        withColumns(updated(aReservation('a', { status: 'expired', releasedAt: at(10) })), { released_at: '2026-10-28 12:00:09.9995+00' }),
      ),
    ])

    expect(invariantsOf(replayed)).toEqual(['I4'])
  })

  it('catches an expired hold released a second time', () => {
    const replayed = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(11, counter(2), updated(aReservation('a', { status: 'expired', releasedAt: at(11) }))),
      committed(12, counter(2), updated(aReservation('a', { status: 'expired', releasedAt: at(12) }))),
    ])

    expect(invariantsOf(replayed)).toEqual(['I4'])
  })

  it('catches a deleted reservation, whose change carries only its id', () => {
    const replayed = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(2, { table: 'reservations', kind: 'DELETE', columns: new Map([['id', 'a']]) }),
    ])

    expect(replayed.violations.map((violation) => violation.message)).toEqual([
      'reservation a was deleted',
      expect.stringMatching(/^the counter moved 1 out of step/),
    ])
  })

  it('reports the counter coming back into step too, here because a release forgot its unit after an earlier lost update', () => {
    const replayed = replay(aDrop({ stock: 5 }), [
      committed(1, counter(4), inserted(aReservation('a'))),
      committed(2, counter(4), inserted(aReservation('b'))),
      committed(11, counter(4), updated(aReservation('a', { status: 'expired', releasedAt: at(11) }))),
    ])

    expect(invariantsOf(replayed)).toEqual(['I2', 'I2'])
  })

  it('catches a deadline moved, even when the confirm then lands before the new one', () => {
    const replayed = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(11, updated(aReservation('a', { status: 'confirmed', confirmedAt: at(11), expiresAt: at(12) }))),
    ])

    expect(replayed.violations.map((violation) => violation.message)).toEqual([
      'reservation a had its deadline moved',
      'reservation a went from held to confirmed at or after its deadline',
    ])
  })

  it('catches a truncated reservations table', () => {
    expect(invariantsOf(replay(aDrop(), [committed(1, { table: 'reservations', kind: 'TRUNCATE', columns: new Map() })]))).toEqual(['stream'])
  })

  it('catches a live reservation moving to another slot, and keeps the slots it holds right afterwards', () => {
    const replayed = replay(aDrop({ approach: 'redis', stock: 3 }), [
      committed(1, inserted(aReservation('a', { slot: 1 }))),
      committed(2, updated(aReservation('a', { slot: 2 }))),
      committed(3, inserted(aReservation('b', { slot: 1 }))),
    ])

    expect(replayed.violations.map((violation) => violation.message)).toEqual(['reservation a moved from slot 1 to 2 while it was live'])
  })

  it('reports holds committed before the start or after the end, with when and by how much, for a clock step to explain', () => {
    const replayed = replay(aDrop({ stock: 5 }), [
      committed(-1, counter(4), inserted(aReservation('a'))),
      committed(128, counter(3), inserted(aReservation('b'))),
    ])

    expect(replayed.violations).toEqual([
      {
        invariant: 'schedule',
        message: 'reservation a committed before the start',
        clockCauses: [{ kind: 'inversion', atMicros: microsAt(-1), byMicros: -1_000_000, resolutionUs: 1 }],
      },
      {
        invariant: 'schedule',
        message: 'reservation b committed after the drop ended, plus the longest a purchase may take',
        clockCauses: [{ kind: 'overrun', atMicros: microsAt(128), byMicros: 1_000_000, withinMs: 7000, resolutionUs: 1 }],
      },
    ])
  })

  it.each([
    ['after', 121],
    ['as', 120],
  ])('gives a hold committed after a drop that ended %s its end time the overrun for a clock step to explain', (_, endedAtSeconds) => {
    const replayed = replay(aDrop({ stock: 5, endedAt: at(endedAtSeconds) }), [committed(128, counter(4), inserted(aReservation('a')))])

    expect(replayed.violations.map((violation) => violation.clockCauses)).toEqual([
      [{ kind: 'overrun', atMicros: microsAt(128), byMicros: 1_000_000, withinMs: 7000, resolutionUs: 1 }],
    ])
  })

  it('reports a hold committed after a drop that ended early, by sell-out, plus the longest a purchase may take, with nothing for a clock step to explain', () => {
    const replayed = replay(aDrop({ stock: 5, endedAt: at(60) }), [committed(68, counter(4), inserted(aReservation('a')))])

    expect(replayed.violations).toEqual([
      { invariant: 'schedule', message: 'reservation a committed after the drop ended, plus the longest a purchase may take' },
    ])
  })

  it('agrees with an end state that the stream leads to', () => {
    const replayed = replay(aDrop(), [
      committed(1, counter(1), inserted(aReservation('a'))),
      committed(2, updated(aReservation('a', { status: 'cancelled', releasedAt: at(2) })), counter(2)),
    ])
    const reservations = [aReservation('a', { status: 'cancelled', releasedAt: at(2) })]

    expect(checkStreamAgainstEnd(replayed, { drop: aDrop(), readAt: at(3), available: 2, reservations, payments: [], requests: [] })).toEqual([])
  })

  it('reports an end state the stream does not lead to, as when the stream lost its last commits', () => {
    const replayed = replay(aDrop(), [committed(1, counter(1), inserted(aReservation('a')))])
    const reservations = [aReservation('b'), aReservation('a', { status: 'cancelled', releasedAt: at(2) })]

    expect(
      checkStreamAgainstEnd(replayed, { drop: aDrop(), readAt: at(3), available: 0, reservations, payments: [], requests: [] }).map(
        (violation) => violation.message,
      ),
    ).toEqual([
      'the change stream and Postgres disagree: available is 1 in the stream and 0 in Postgres',
      'the change stream and Postgres disagree: reservation b is missing in the stream and held in Postgres',
      'the change stream and Postgres disagree: reservation a is held in the stream and cancelled in Postgres',
    ])
  })

  it('ignores other drops in the same stream', () => {
    const replayed = replay(aDrop(), [
      committed(1, counter(0, 8), inserted(aReservation('x'), 8), inserted(aReservation('y'), 8), inserted(aReservation('z'), 8)),
    ])

    expect(replayed.violations).toEqual([])
    expect(replayed.maxTaken).toBe(0)
  })
})
