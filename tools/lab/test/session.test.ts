import { describe, expect, it } from 'vitest'
import { anchorDrift, type AnchorNumbers, type Attempt, heldAnchor, pastSession, referenceAnchor, rotated, tryAgain } from '../src/session/rules.ts'
import { series } from '../src/session/series.ts'
import { reportedVerdict } from '../src/runs.ts'
import { aQuietRun, aVerdict } from './builders.ts'

const aPastSession = (session: number, stood: boolean, timeToSellOutMs: number) => ({ session, stood, anchor: { timeToSellOutMs } })
const aSummary = (session: unknown, runAgain: unknown, numbers: unknown) => ({ session, runAgain, anchor: { numbers } })
const now: AnchorNumbers = { timeToSellOutMs: 1000 }

function anAttempt(problems: string[], asExpected = true): Attempt {
  return { database: 'szechuan_run_1', problems, asExpected, verdict: reportedVerdict(aVerdict(!asExpected)), quiet: aQuietRun() }
}

const noisy = ['Windows outside the VM averaged 13.0% of the machine']

describe('the anchor', () => {
  it('lets a session stand while each deciding number is within 10% of the first session', () => {
    expect(anchorDrift({ timeToSellOutMs: 1000, winnersPurchaseP50Ms: 20 }, { timeToSellOutMs: 1090, winnersPurchaseP50Ms: 18.5 }, 'e1b')).toEqual([])
  })

  it('sends a session back when a deciding number moved more than 10%, in either direction', () => {
    expect(anchorDrift({ timeToSellOutMs: 1000, winnersPurchaseP50Ms: 20 }, { timeToSellOutMs: 1150, winnersPurchaseP50Ms: 17 }, 'e1b')).toEqual([
      "the anchor's timeToSellOutMs moved 15.0% from e1b's first session",
      "the anchor's winnersPurchaseP50Ms moved -15.0% from e1b's first session",
    ])
  })

  it('sends a session back when a deciding number is missing on either side', () => {
    expect(anchorDrift({ timeToSellOutMs: null }, { timeToSellOutMs: 900 }, 'e1b')).toEqual(["the anchor's timeToSellOutMs has nothing to compare"])
  })

  it('compares a session with the earliest session of the series that stood', () => {
    expect(referenceAnchor([aPastSession(3, true, 1200), aPastSession(1, false, 700), aPastSession(2, true, 900)], now)).toEqual({ timeToSellOutMs: 900 })
  })

  it('makes a session its own reference until one of the series stands', () => {
    expect(referenceAnchor([aPastSession(1, false, 700)], now)).toBe(now)
  })

  it("holds a series that borrows its anchor to the other series' earliest session that stood", () => {
    expect(heldAnchor('e1b', [aPastSession(2, true, 1100), aPastSession(1, false, 700), aPastSession(3, true, 1200)])).toEqual({ timeToSellOutMs: 1100 })
  })

  it('refuses a borrowed anchor while the other series has no session that stood, instead of judging a session by itself', () => {
    expect(() => heldAnchor('e1b', [aPastSession(1, false, 700)])).toThrow("the anchor is held to e1b's first session that stood, and e1b has none")
  })

  it("holds e1b-20k to e1b's sessions and runs its anchor as e1b does, so the two are compared on the same run", () => {
    const twenty = series.get('e1b-20k')
    expect(twenty?.anchorFrom).toBe('e1b')
    expect(twenty?.anchor).toEqual(series.get('e1b')?.anchor)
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

  it('refuses a summary without its session number, its verdict or its anchor, so no number is reused and no reference is lost', () => {
    expect(() => pastSession(aSummary(null, false, now))).toThrow()
    expect(() => pastSession(aSummary(2, undefined, now))).toThrow()
    expect(() => pastSession(aSummary(2, false, { timeToSellOutMs: '900' }))).toThrow()
    expect(() => pastSession({ session: 2, runAgain: false })).toThrow()
  })
})

describe('the attempts at a run', () => {
  it('stop at the first clean attempt', () => {
    expect(tryAgain([anAttempt(noisy), anAttempt([])], 3)).toBe(false)
  })

  it('try a noisy run again until the retries are spent', () => {
    expect(tryAgain([anAttempt(noisy)], 3)).toBe(true)
    expect(tryAgain([anAttempt(noisy), anAttempt(noisy), anAttempt(noisy), anAttempt(noisy)], 3)).toBe(false)
  })

  it("stop at a verdict that isn't its approach's, even when the run was noisy, so a retry can't hide a broken approach", () => {
    expect(tryAgain([anAttempt(noisy, false)], 3)).toBe(false)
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
