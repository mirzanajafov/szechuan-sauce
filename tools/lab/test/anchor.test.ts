import { describe, expect, it } from 'vitest'
import { anchorDrift, type AnchorNumbers, pastSession, referenceAnchor, rotated } from '../src/anchor.ts'

const aPastSession = (session: number, stood: boolean, timeToSellOutMs: number) => ({ session, stood, anchor: { timeToSellOutMs } })
const aSummary = (session: unknown, runAgain: unknown, numbers: unknown) => ({ session, runAgain, anchor: { numbers } })
const now: AnchorNumbers = { timeToSellOutMs: 1000 }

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

  it('compares a session with the earliest session of the series that stood', () => {
    expect(referenceAnchor([aPastSession(3, true, 1200), aPastSession(1, false, 700), aPastSession(2, true, 900)], now)).toEqual({ timeToSellOutMs: 900 })
  })

  it('makes a session its own reference until one of the series stands', () => {
    expect(referenceAnchor([aPastSession(1, false, 700)], now)).toBe(now)
  })
})

describe('a past session read back from its summary', () => {
  it("carries its number, whether it stood, and its anchor's deciding numbers", () => {
    expect(pastSession(aSummary(2, false, { timeToSellOutMs: 900, winnersPurchaseP50Ms: null }))).toEqual({
      session: 2,
      stood: true,
      anchor: { timeToSellOutMs: 900, winnersPurchaseP50Ms: null },
    })
  })

  it('has no anchor when the numbers are malformed', () => {
    expect(pastSession(aSummary(2, true, { timeToSellOutMs: '900' })).anchor).toBeUndefined()
    expect(pastSession({ session: 2, runAgain: true }).anchor).toBeUndefined()
  })

  it('refuses a summary without its session number or its verdict, so no number is reused', () => {
    expect(() => pastSession(aSummary(null, false, now))).toThrow()
    expect(() => pastSession(aSummary(2, undefined, now))).toThrow()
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
