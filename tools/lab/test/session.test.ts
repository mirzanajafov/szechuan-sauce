import { describe, expect, it } from 'vitest'
import {
  anchorDrift,
  type AnchorNumbers,
  type Attempt,
  cellsUntilSentBack,
  clockReference,
  closingAnchorOf,
  heldAnchor,
  pastSession,
  referenceAnchor,
  rotated,
  runsAgain,
  tryAgain,
  whySentBack,
} from '../src/session/rules.ts'
import { dropPlan, reportedVerdict } from '../src/runs.ts'
import { aQuietRun, aVerdict } from './builders.ts'

const aPastSession = (session: number, stood: boolean, timeToSellOutMs: number) => ({
  session,
  stood,
  anchor: { timeToSellOutMs },
  clocks: new Map<string, number>(),
})
const aSummary = (session: unknown, runAgain: unknown, numbers: unknown, runs: unknown[] = []) => ({ session, runAgain, anchor: { numbers }, runs })
const now: AnchorNumbers = { timeToSellOutMs: 1000 }
const anchorPlan = dropPlan('update', 10_000, 1000)
const naivePlan = dropPlan('naive', 20_000, 1000)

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

const aRun = (plan: object, attempts: Attempt[], role?: string) => {
  const last = attempts.at(-1)
  return { plan, role, attempts, used: last?.problems.length === 0, asExpected: last?.asExpected === true }
}
const noisyClock = ["the clock averaged 170% of base against 150% in this session's first clean run"]
const usedAt = (clock: number) => [anAttempt([], true, clock)]
const referenceFor = (past: unknown[], role: 'anchor' | 'cell' | 'closing anchor', plan: ReturnType<typeof dropPlan>) =>
  clockReference(
    past.map((summary) => pastSession(summary)),
    role,
    plan,
    149,
  )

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

  it('refuses a summary without its session number, its verdict or its anchor, so no number is reused and no reference is lost', () => {
    expect(() => pastSession(aSummary(null, false, now))).toThrow()
    expect(() => pastSession(aSummary(2, undefined, now))).toThrow()
    expect(() => pastSession(aSummary(2, false, { timeToSellOutMs: '900' }))).toThrow()
    expect(() => pastSession({ session: 2, runAgain: false })).toThrow()
  })
})

describe("the clock a run's clock is compared with", () => {
  it("is the same run's clock in the series' first session that stood, so a cell that runs hotter than the anchor on its own load is held to itself", () => {
    const past = [
      aSummary(3, false, now, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(180), 'cell')]),
      aSummary(1, true, now, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(120), 'cell')]),
      aSummary(2, false, now, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(164), 'cell')]),
    ]
    expect(referenceFor(past, 'cell', naivePlan)).toEqual({ clock: 164, from: 'the same cell in session 2' })
  })

  it("takes the clock of a run's last attempt, and only of a run that was used and gave its verdict", () => {
    const update = dropPlan('update', 20_000, 1000)
    const runs = [
      aRun(anchorPlan, usedAt(150), 'anchor'),
      aRun(naivePlan, [anAttempt(noisyClock, true, 170), anAttempt([], true, 160)], 'cell'),
      aRun(update, [anAttempt([], false, 140)], 'cell'),
    ]
    expect(referenceFor([aSummary(1, false, now, runs)], 'cell', naivePlan)?.clock).toBe(160)
    expect(referenceFor([aSummary(1, false, now, runs)], 'cell', update)).toEqual({ clock: 149, from: "this session's first clean run" })
  })

  it('keeps an anchor, a cell and a closing anchor with the same plan apart', () => {
    const runs = [aRun(anchorPlan, usedAt(157), 'anchor'), aRun(anchorPlan, usedAt(151), 'cell'), aRun(anchorPlan, usedAt(155), 'closing anchor')]
    expect(referenceFor([aSummary(1, false, now, runs)], 'cell', anchorPlan)?.clock).toBe(151)
    expect(referenceFor([aSummary(1, false, now, runs)], 'closing anchor', anchorPlan)?.clock).toBe(155)
  })

  it('reads a summary from before runs had roles as its anchor first and its cells after it', () => {
    const runs = [aRun(anchorPlan, usedAt(157)), aRun(anchorPlan, usedAt(151))]
    expect(referenceFor([aSummary(1, false, now, runs)], 'cell', anchorPlan)?.clock).toBe(151)
  })

  it("is this session's first clean run in a new series' first session, or while no session that stood has such a run", () => {
    const fallback = { clock: 149, from: "this session's first clean run" }
    expect(referenceFor([], 'cell', naivePlan)).toEqual(fallback)
    expect(referenceFor([], 'closing anchor', anchorPlan)).toEqual(fallback)
    expect(referenceFor([aSummary(1, true, now, [aRun(naivePlan, usedAt(120), 'cell')])], 'cell', naivePlan)).toEqual(fallback)
    expect(referenceFor([aSummary(1, false, now, [aRun(anchorPlan, usedAt(150), 'anchor')])], 'cell', naivePlan)).toEqual(fallback)
  })

  it('is the earliest session that stood with such a run, so a closing anchor or a cell added later gets a reference once it has one', () => {
    const past = [
      aSummary(1, false, now, [aRun(anchorPlan, usedAt(163), 'anchor'), aRun(naivePlan, usedAt(164), 'cell')]),
      aSummary(2, false, now, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(anchorPlan, usedAt(152), 'closing anchor')]),
    ]
    expect(referenceFor(past, 'closing anchor', anchorPlan)).toEqual({ clock: 152, from: 'the same closing anchor in session 2' })
    expect(referenceFor(past, 'cell', naivePlan)).toEqual({ clock: 164, from: 'the same cell in session 1' })
  })

  it("is none for a session's first clean run, so the anchor is judged against itself and never against another evening", () => {
    expect(clockReference([pastSession(aSummary(1, false, now, [aRun(anchorPlan, usedAt(163), 'anchor')]))], 'anchor', anchorPlan, undefined)).toBeNull()
  })
})

describe('whether a session has to be run again', () => {
  it('compares the closing anchor with the opening one, and has nothing to compare when no closing anchor ran', () => {
    expect(closingAnchorOf({ timeToSellOutMs: 3000 }, { timeToSellOutMs: 3400 })).toEqual({
      numbers: { timeToSellOutMs: 3400 },
      drift: ["the anchor's timeToSellOutMs moved 13.3% from the opening anchor"],
    })
    expect(closingAnchorOf({ timeToSellOutMs: 3000 }, { timeToSellOutMs: 3200 })?.drift).toEqual([])
    expect(closingAnchorOf({ timeToSellOutMs: 3000 }, undefined)).toBeNull()
  })

  it('stands only when the opening anchor held, the closing anchor held, and every run was used and gave its verdict', () => {
    const run = aRun(naivePlan, usedAt(150))
    const held = { drift: [] }
    expect(runsAgain([], held, [run, run])).toBe(false)
    expect(runsAgain(["the anchor's timeToSellOutMs moved 12.0% from e1b's first session"], null, [run])).toBe(true)
    expect(runsAgain([], { drift: ["the anchor's timeToSellOutMs moved 13.3% from the opening anchor"] }, [run, run])).toBe(true)
    expect(runsAgain([], held, [run, aRun(naivePlan, [anAttempt(noisy)])])).toBe(true)
    expect(runsAgain([], held, [run, aRun(naivePlan, [anAttempt([], false)])])).toBe(true)
  })
})

describe('why a run sends its session back', () => {
  it('is nothing for a run that was used and gave its verdict', () => {
    expect(whySentBack(aRun(naivePlan, [anAttempt(noisy), anAttempt([])]))).toBeUndefined()
  })

  it("is the last attempt's problems for a run that stayed unusable after its retries", () => {
    expect(whySentBack(aRun(naivePlan, [anAttempt(noisy), anAttempt(['the generator lagged 25.2 ms at p99'])]))).toBe(
      'it stayed unusable after its retries: the generator lagged 25.2 ms at p99',
    )
  })

  it('is the wrong verdict first, since that may be a bug rather than noise', () => {
    expect(whySentBack(aRun(naivePlan, [anAttempt(noisy, false)]))).toBe("it gave a verdict that isn't its approach's")
  })
})

describe('the cells of a session', () => {
  const update = dropPlan('update', 20_000, 1000)
  const outcomes = new Map([
    [JSON.stringify(naivePlan), aRun(naivePlan, usedAt(160))],
    [JSON.stringify(update), aRun(update, [anAttempt(noisy), anAttempt(noisy), anAttempt(noisy), anAttempt(noisy)])],
    [JSON.stringify(anchorPlan), aRun(anchorPlan, usedAt(150))],
  ])
  const runInOrder = (ran: string[]) => (plan: object) => {
    ran.push(JSON.stringify(plan))
    const outcome = outcomes.get(JSON.stringify(plan))
    return outcome ? Promise.resolve(outcome) : Promise.reject(new Error('no such plan'))
  }

  it('stop at the first cell that sends the session back, and run none after it', async () => {
    const ran: string[] = []
    const { ran: cells, sentBack } = await cellsUntilSentBack([naivePlan, update, anchorPlan], runInOrder(ran), false)
    expect(cells).toHaveLength(2)
    expect(ran).toEqual([JSON.stringify(naivePlan), JSON.stringify(update)])
    expect(sentBack).toBe(`${JSON.stringify(update)} sends this session back: it stayed unusable after its retries: ${noisy.join('; ')}`)
  })

  it('all run in a rehearsal, which nothing sends back', async () => {
    const ran: string[] = []
    const { ran: cells, sentBack } = await cellsUntilSentBack([naivePlan, update, anchorPlan], runInOrder(ran), true)
    expect(cells).toHaveLength(3)
    expect(sentBack).toBeUndefined()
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
