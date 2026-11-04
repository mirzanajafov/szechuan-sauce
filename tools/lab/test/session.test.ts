import { describe, expect, it } from 'vitest'
import {
  anchorDrift,
  type AnchorNumbers,
  type Attempt,
  clockReference,
  heldAnchor,
  pastSession,
  referenceAnchor,
  rotated,
  tryAgain,
} from '../src/session/rules.ts'
import { dropPlan, reportedVerdict } from '../src/runs.ts'
import { aQuietRun, aVerdict } from './builders.ts'

const aPastSession = (session: number, stood: boolean, timeToSellOutMs: number, clocks = new Map<string, number>()) => ({
  session,
  stood,
  anchor: { timeToSellOutMs },
  clocks,
})
const aSummary = (session: unknown, runAgain: unknown, numbers: unknown, runs: unknown[] = []) => ({ session, runAgain, anchor: { numbers }, runs })
const now: AnchorNumbers = { timeToSellOutMs: 1000 }
const anchorPlan = dropPlan('update', 10_000, 1000)
const naivePlan = dropPlan('naive', 20_000, 1000)
const clockOf = (plan: object, clock: number) => new Map([[JSON.stringify(plan), clock]])

function anAttempt(problems: string[], asExpected = true, clock = 136): Attempt {
  return {
    database: 'szechuan_run_1',
    problems,
    asExpected,
    verdict: reportedVerdict(aVerdict(!asExpected)),
    quiet: aQuietRun({ processorPerformanceMean: clock }),
    clockReference: null,
  }
}

const aRun = (plan: object, attempts: Attempt[]) => {
  const last = attempts.at(-1)
  return { plan, attempts, used: last?.problems.length === 0, asExpected: last?.asExpected }
}

const noisy = ['Windows outside the VM averaged 13.0% of the machine']

describe('the anchor', () => {
  it('lets a session stand while each deciding number is within 10% of the first session', () => {
    expect(
      anchorDrift({ timeToSellOutMs: 1000, winnersPurchaseP50Ms: 20 }, { timeToSellOutMs: 1090, winnersPurchaseP50Ms: 18.5 }, "e1b's first session"),
    ).toEqual([])
  })

  it('sends a session back when a deciding number moved more than 10%, in either direction', () => {
    expect(
      anchorDrift({ timeToSellOutMs: 1000, winnersPurchaseP50Ms: 20 }, { timeToSellOutMs: 1150, winnersPurchaseP50Ms: 17 }, "e1b's first session"),
    ).toEqual(["the anchor's timeToSellOutMs moved 15.0% from e1b's first session", "the anchor's winnersPurchaseP50Ms moved -15.0% from e1b's first session"])
  })

  it('sends a session back when a deciding number is missing on either side', () => {
    expect(anchorDrift({ timeToSellOutMs: null }, { timeToSellOutMs: 900 }, "e1b's first session")).toEqual([
      "the anchor's timeToSellOutMs has nothing to compare",
    ])
  })

  it('sends a session back when the anchor run again at its end moved more than 10% from the one at its start', () => {
    expect(anchorDrift({ timeToSellOutMs: 3000 }, { timeToSellOutMs: 3400 }, 'the opening anchor')).toEqual([
      "the anchor's timeToSellOutMs moved 13.3% from the opening anchor",
    ])
    expect(anchorDrift({ timeToSellOutMs: 3000 }, { timeToSellOutMs: 3200 }, 'the opening anchor')).toEqual([])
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
})

describe('a past session read back from its summary', () => {
  it("carries its number, whether it stood, and its anchor's deciding numbers", () => {
    expect(pastSession(aSummary(2, false, { timeToSellOutMs: 900, winnersPurchaseP50Ms: null }))).toEqual({
      session: 2,
      stood: true,
      anchor: { timeToSellOutMs: 900, winnersPurchaseP50Ms: null },
      clocks: new Map(),
    })
  })

  it('carries the clock each cell was used at, from its last attempt and its first run, and none for a cell it did not use', () => {
    const update = dropPlan('update', 20_000, 1000)
    const runs = [
      aRun(anchorPlan, [anAttempt([], true, 150)]),
      aRun(naivePlan, [anAttempt(['the clock averaged 170% of base against 150% in the run it is compared with'], true, 170), anAttempt([], true, 160)]),
      aRun(update, [anAttempt([], false, 140)]),
      aRun(anchorPlan, [anAttempt([], true, 155)]),
    ]
    expect(pastSession(aSummary(1, false, now, runs)).clocks).toEqual(new Map([...clockOf(anchorPlan, 150), ...clockOf(naivePlan, 160)]))
  })

  it('refuses a summary without its session number, its verdict or its anchor, so no number is reused and no reference is lost', () => {
    expect(() => pastSession(aSummary(null, false, now))).toThrow()
    expect(() => pastSession(aSummary(2, undefined, now))).toThrow()
    expect(() => pastSession(aSummary(2, false, { timeToSellOutMs: '900' }))).toThrow()
    expect(() => pastSession({ session: 2, runAgain: false })).toThrow()
  })
})

describe("the clock a run's clock is compared with", () => {
  it("is the same cell's in the series' first session that stood", () => {
    const past = [
      aPastSession(3, true, 1000, clockOf(naivePlan, 170)),
      aPastSession(1, false, 1000, clockOf(naivePlan, 120)),
      aPastSession(2, true, 1000, clockOf(naivePlan, 162)),
    ]
    expect(clockReference(past, naivePlan, 149)).toEqual({ clock: 162, from: 'the same cell in session 2' })
  })

  it("is this session's first clean run while no session stood, or when the first one that stood has no such cell", () => {
    const fallback = { clock: 149, from: "this session's first clean run" }
    expect(clockReference([aPastSession(1, false, 1000, clockOf(naivePlan, 120))], naivePlan, 149)).toEqual(fallback)
    expect(clockReference([aPastSession(1, true, 1000, clockOf(anchorPlan, 150))], naivePlan, 149)).toEqual(fallback)
  })

  it('is none for the first run of a first session, which is judged against its own clock', () => {
    expect(clockReference([], anchorPlan, undefined)).toBeUndefined()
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
