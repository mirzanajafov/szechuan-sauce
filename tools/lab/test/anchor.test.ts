import { describe, expect, it } from 'vitest'
import { anchorDrift, anchorOf, rotated } from '../src/anchor.ts'

describe('the anchor', () => {
  it('lets a session stand while each deciding number is within 10% of the first session', () => {
    expect(anchorDrift({ timeToSellOutMs: 1000, winnersPurchaseP50Ms: 20 }, { timeToSellOutMs: 1090, winnersPurchaseP50Ms: 18.5 })).toEqual([])
  })

  it('sends a session back when a deciding number moved more than 10%, in either direction', () => {
    expect(anchorDrift({ timeToSellOutMs: 1000, winnersPurchaseP50Ms: 20 }, { timeToSellOutMs: 1150, winnersPurchaseP50Ms: 17 })).toEqual([
      "the anchor's timeToSellOutMs moved 15.0% from the series' first session",
      "the anchor's winnersPurchaseP50Ms moved -15.0% from the series' first session",
    ])
  })

  it('sends a session back when a deciding number is missing on either side', () => {
    expect(anchorDrift({ timeToSellOutMs: null }, { timeToSellOutMs: 900 })).toEqual(["the anchor's timeToSellOutMs has nothing to compare"])
  })

  it("reads the deciding numbers back from a committed session's summary, and nothing from anything else", () => {
    expect(anchorOf({ anchor: { numbers: { timeToSellOutMs: 900, winnersPurchaseP50Ms: null } } })).toEqual({
      timeToSellOutMs: 900,
      winnersPurchaseP50Ms: null,
    })
    expect(anchorOf({ anchor: { numbers: { timeToSellOutMs: '900' } } })).toBeUndefined()
    expect(anchorOf({})).toBeUndefined()
  })
})

describe('the order of the cells', () => {
  it('starts each session one cell further along, so every cell takes its turn first', () => {
    expect([1, 2, 3, 4].map((session) => rotated(['a', 'b', 'c'], session - 1))).toEqual([
      ['a', 'b', 'c'],
      ['b', 'c', 'a'],
      ['c', 'a', 'b'],
      ['a', 'b', 'c'],
    ])
  })
})
