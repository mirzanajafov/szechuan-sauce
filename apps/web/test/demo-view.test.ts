import { describe, expect, it } from 'vitest'
import { choiceOf, currentOf, startAnswerOf, viewOf } from '../src/demo-view.ts'
import { aCurrent, aDrop, aDropView } from './builders.ts'

describe('what the page reads', () => {
  it('reads a current drop, with its live snapshot or none, and a verdict pending or checked', () => {
    const checked = aCurrent({ live: null, verdict: { state: 'checked', violations: [{ invariant: 'I1', message: 'drop 1 held 1,001 units of 1,000' }] } })

    expect(currentOf(aCurrent())).toEqual(aCurrent())
    expect(currentOf(checked)).toEqual(checked)
    expect(viewOf(aDropView())).toEqual(aDropView())
    expect(viewOf({ state: 'none' })).toEqual({ state: 'none' })
  })

  it.each([
    ['an approach no drop has', { drop: { ...aDrop(), approach: 'fastest' } }],
    ['a negative count', { live: { ...aCurrent().live, held: -1 } }],
    ['a verdict without its state', { verdict: { violations: [] } }],
    ['a violation without its message', { verdict: { state: 'checked', violations: [{ invariant: 'I1' }] } }],
    ['no live snapshot at all', { live: undefined }],
  ])('refuses a current drop with %s', (_, changes) => {
    expect(currentOf({ ...aCurrent(), ...changes })).toBeUndefined()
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

  it('takes a start only for one of the six approaches with the room on or off', () => {
    expect(choiceOf({ approach: 'queue', room: true })).toEqual({ approach: 'queue', room: true })
    expect(choiceOf({ approach: 'fastest', room: true })).toBeUndefined()
    expect(choiceOf({ approach: 'queue', room: 'yes' })).toBeUndefined()
    expect(choiceOf('queue')).toBeUndefined()
  })
})
