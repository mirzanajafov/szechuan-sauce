import { describe, expect, it } from 'vitest'
import { shownCrowd, shownStatus, viewOf } from '../src/demo-view.ts'
import { aCurrent, aDrop, aDropView } from './builders.ts'

describe('what the page reads from its stream', () => {
  it('reads a drop, no drop yet, and an unreachable API, and nothing else', () => {
    expect(viewOf(aDropView())).toEqual(aDropView())
    expect(viewOf({ state: 'none' })).toEqual({ state: 'none' })
    expect(viewOf({ state: 'unavailable' })).toEqual({ state: 'unavailable' })
    expect(viewOf({ state: 'drop', current: { drop: null } })).toBeUndefined()
    expect(viewOf({ state: 'gone' })).toBeUndefined()
    expect(viewOf('drop')).toBeUndefined()
  })
})

describe('what the drop report shows', () => {
  it("takes the status from the snapshot that holds the counts, so the two can't disagree", () => {
    const current = aCurrent({ drop: aDrop({ status: 'sold_out' }) })

    expect(shownStatus({ ...current, live: current.live && { ...current.live, status: 'selling' } })).toBe('selling')
  })

  it("falls back to Postgres's status while there is no snapshot yet", () => {
    expect(shownStatus(aCurrent({ drop: aDrop({ status: 'scheduled' }), live: null }))).toBe('scheduled')
  })
})

describe("the crowd's numbers on the page", () => {
  it('are shown once the crowd has sent someone, and not before or without a crowd', () => {
    const numbers = { buyers: 0, winners: 0, holdP99Ms: null, earlierLoserShare: null }

    expect(shownCrowd(aCurrent())).toBeNull()
    expect(shownCrowd(aCurrent({ crowd: numbers }))).toBeNull()
    expect(shownCrowd(aCurrent({ crowd: { ...numbers, buyers: 120 } }))).toEqual({ ...numbers, buyers: 120 })
  })
})
