import { describe, expect, it } from 'vitest'
import { approaches, choiceOf, currentOf, type DemoCurrent, type DemoDrop, liveOf, startAnswerOf, verdictOf } from '../src/index.ts'

function aDrop(overrides: Partial<DemoDrop> = {}): DemoDrop {
  return {
    id: 1_000_001,
    approach: 'update',
    room: false,
    stock: 1000,
    status: 'selling',
    startsAt: '2026-11-19T10:00:15.000Z',
    endsAt: '2026-11-19T10:02:15.000Z',
    ...overrides,
  }
}

function aCurrent(overrides: Partial<DemoCurrent> = {}): DemoCurrent {
  return {
    drop: aDrop(),
    live: { dropId: 1_000_001, status: 'selling', sellable: 640, held: 250, confirmed: 110, oversold: 0, line: { waiting: 30, admitted: 360 } },
    verdict: { state: 'pending' },
    ...overrides,
  }
}

describe('the demo wire format, read on both sides of it', () => {
  it('reads a current drop, with its live snapshot or none, and a verdict pending, checked or unchecked', () => {
    const checked = aCurrent({
      live: null,
      verdict: { state: 'checked', told: 'checked', violations: [{ invariant: 'I1', message: 'drop 1 held 1,001 units of 1,000' }] },
    })
    const unchecked = aCurrent({ verdict: { state: 'unchecked', reason: 'the check ran past its 10 s budget' } })

    expect(currentOf(aCurrent())).toEqual(aCurrent())
    expect(currentOf(checked)).toEqual(checked)
    expect(currentOf(unchecked)).toEqual(unchecked)
  })

  it.each([
    ['an approach no drop has', { drop: { ...aDrop(), approach: 'fastest' } }],
    ['a negative count', { live: { ...aCurrent().live, held: -1 } }],
    ['a line without its admitted count', { live: { ...aCurrent().live, line: { waiting: 3 } } }],
    ['a verdict without its state', { verdict: { violations: [] } }],
    ['a violation without its message', { verdict: { state: 'checked', told: 'checked', violations: [{ invariant: 'I1' }] } }],
    ['a checked verdict that does not say whether it covered the told answers', { verdict: { state: 'checked', violations: [] } }],
    ['a checked verdict with told as a yes or no', { verdict: { state: 'checked', told: true, violations: [] } }],
    ['an unchecked verdict without its reason', { verdict: { state: 'unchecked' } }],
    ['no live snapshot at all', { live: undefined }],
  ])('refuses a current drop with %s', (_, changes) => {
    expect(currentOf({ ...aCurrent(), ...changes })).toBeUndefined()
  })

  it('reads a snapshot and a verdict on their own, as the API reads them back from Redis', () => {
    expect(liveOf(aCurrent().live)).toEqual(aCurrent().live)
    expect(liveOf({ ...aCurrent().live, status: 'open for business' })).toBeUndefined()
    expect(verdictOf({ state: 'checked', told: 'none sent', violations: [] })).toEqual({ state: 'checked', told: 'none sent', violations: [] })
    expect(verdictOf({ state: 'checked', told: 'unknown', violations: [] })).toEqual({ state: 'checked', told: 'unknown', violations: [] })
    expect(verdictOf({ violations: [] })).toBeUndefined()
  })

  it('reads every answer to a start, and refuses one it does not know', () => {
    const drop = aDrop({ status: 'scheduled' })

    expect(startAnswerOf({ outcome: 'started', drop })).toEqual({ outcome: 'started', drop })
    expect(startAnswerOf({ outcome: 'running', drop })).toEqual({ outcome: 'running', drop })
    expect(startAnswerOf({ outcome: 'cooling_down', retryAfterMs: 412_000 })).toEqual({ outcome: 'cooling_down', retryAfterMs: 412_000 })
    expect(startAnswerOf({ outcome: 'rate_limited', retryAfterMs: 1_200_000 })).toEqual({ outcome: 'rate_limited', retryAfterMs: 1_200_000 })
    expect(startAnswerOf({ outcome: 'started' })).toBeUndefined()
    expect(startAnswerOf({ message: 'Bad Request' })).toBeUndefined()
  })

  it('takes a start only for one of the six approaches, in their order, with the room on or off', () => {
    expect(approaches).toEqual(['naive', 'update', 'for_update', 'optimistic', 'redis', 'queue'])
    expect(choiceOf({ approach: 'queue', room: true })).toEqual({ approach: 'queue', room: true })
    expect(choiceOf({ approach: 'fastest', room: true })).toBeUndefined()
    expect(choiceOf({ approach: 'queue', room: 'yes' })).toBeUndefined()
    expect(choiceOf('queue')).toBeUndefined()
  })
})
