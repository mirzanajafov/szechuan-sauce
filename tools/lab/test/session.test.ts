import { summarize } from '@szechuan/loadgen'
import { describe, expect, it } from 'vitest'
import {
  afterClosing,
  anchorDrift,
  anchorReasons,
  capacities,
  cellRole,
  type AnchorNumbers,
  type Attempt,
  runsUntilSentBack,
  clockReference,
  faultReadings,
  firstAnchor,
  heldAnchor,
  historyOf,
  judgedAnchor,
  missingSettleLines,
  pastSession,
  probeReadings,
  samplerPairs,
  referenceAnchor,
  type RunRole,
  runsAgain,
  skippedRuns,
  traceRefusal,
  tryAgain,
  whySentBack,
} from '../src/session/rules.ts'
import { currentEpoch } from '../src/epoch.ts'
import { sessionOptions } from '../src/session/options.ts'
import { traceSettings } from '../src/trace.ts'
import { capacityPlan, type DropPlan, dropPlan, reportedVerdict, unsampledRedisDrop, verdictAsExpected } from '../src/runs.ts'
import { aDowntime, aFaultLog, aJudgedRun, aQuietRun, aSettledDrop, aVerdict } from './builders.ts'

const aPastSession = (session: number, stood: boolean, timeToSellOutMs: number, traced = false, epoch = currentEpoch) => ({
  session,
  epoch,
  stood,
  traced,
  anchor: { timeToSellOutMs },
  clocks: new Map<string, number>(),
})
const aSummary = (session: unknown, runAgain: unknown, numbers: unknown, runs: unknown[] = []) => ({ session, runAgain, anchor: { numbers }, runs })
const now: AnchorNumbers = { timeToSellOutMs: 1000 }
const anchorPlan = dropPlan('update', 10_000, 1000)
const naivePlan = dropPlan('naive', 20_000, 1000)

function anAttempt(problems: string[], verdictAsExpected = true, clock = 136): Attempt {
  return {
    database: 'szechuan_run_1',
    problems,
    verdictAsExpected,
    refusedConstraints: [],
    verdict: reportedVerdict(aVerdict(!verdictAsExpected)),
    quiet: aQuietRun({ processorPerformanceMean: clock }),
    wallClock: { readingCount: 12_000, longestGapMs: 11, gapUnknown: null, steps: [], sampler: 'stopped' },
    explained: 0,
    firstExplained: [],
    tickFailures: 0,
    firstTickFailures: [],
    refusedWrites: 0,
    firstRefusedWrites: [],
  }
}

const aRun = (plan: object, attempts: Attempt[], role: RunRole = 'cell') => {
  const last = attempts.at(-1)
  return { plan, role, attempts, used: last?.problems.length === 0 }
}
const withoutRole = ({ plan, attempts, used }: ReturnType<typeof aRun>) => ({ plan, attempts, used })
const noisyClock = ["the clock averaged 170% of base against 150% in this session's first clean run"]
const usedAt = (clock: number) => [anAttempt([], true, clock)]
const standing = (session: number, runs: unknown[]) => aSummary(session, false, now, runs)
const traced = (session: number, runs: unknown[]) => ({ ...standing(session, runs), settings: { trace: traceSettings } })
const sentBack = (session: number, runs: unknown[]) => aSummary(session, true, now, runs)
const referenceFor = (past: unknown[], role: RunRole, plan: DropPlan) =>
  clockReference(
    past.map((summary) => pastSession(summary)),
    role,
    plan,
    149,
  )

const noisy = ['Windows outside the VM averaged 13.0% of the machine']

describe('the anchor', () => {
  it('lets a deciding number move exactly 10% either way, and no more', () => {
    expect(anchorDrift({ timeToSellOutMs: 3000 }, { timeToSellOutMs: 3300 }, 'the opening anchor')).toEqual([])
    expect(anchorDrift({ timeToSellOutMs: 3000 }, { timeToSellOutMs: 2700 }, 'the opening anchor')).toEqual([])
    expect(anchorDrift({ timeToSellOutMs: 3000 }, { timeToSellOutMs: 3301 }, 'the opening anchor')).toEqual([
      "the anchor's timeToSellOutMs moved 10.0% from the opening anchor",
    ])
    expect(anchorDrift({ timeToSellOutMs: 3000 }, { timeToSellOutMs: 2699 }, 'the opening anchor')).toEqual([
      "the anchor's timeToSellOutMs moved -10.0% from the opening anchor",
    ])
  })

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
    expect(heldAnchor('e1b', [aPastSession(2, true, 1100), aPastSession(1, false, 700), aPastSession(3, true, 1200)], false)).toEqual({
      from: 'e1b',
      numbers: { timeToSellOutMs: 1100 },
    })
  })

  it('refuses a borrowed anchor while the other series has no session that stood, instead of judging a session by itself', () => {
    expect(() => heldAnchor('e1b', [aPastSession(1, false, 700)], false)).toThrow(
      "the anchor is held to e1b's first session that stood in epoch 2, and e1b has none",
    )
  })

  it("numbers sessions across epochs but holds a session only to its own epoch's, so the first that stands in a new epoch draws the line again", () => {
    const earlier = aSummary(12, false, { timeToSellOutMs: 4100 }, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(120), 'cell')])
    const sentBackFirst = { ...aSummary(16, true, { timeToSellOutMs: 2700 }, [aRun(anchorPlan, usedAt(160), 'anchor')]), epoch: 2 }
    const firstToStand = {
      ...aSummary(17, false, { timeToSellOutMs: 2900 }, [aRun(anchorPlan, usedAt(160), 'anchor'), aRun(naivePlan, usedAt(180), 'cell')]),
      epoch: 2,
    }

    const history = historyOf([earlier, sentBackFirst, firstToStand])

    expect(history.next).toBe(18)
    expect(history.past.map(({ session }) => session)).toEqual([16, 17])
    expect(referenceAnchor(history.past, now)).toEqual({ timeToSellOutMs: 2900 })
    expect(clockReference(history.past, 'cell', naivePlan, 150)).toEqual({ clock: 180, from: 'the same cell in session 17' })
    expect(history.past.filter(({ stood }) => stood)).toHaveLength(1)
    expect(() => heldAnchor('e2', historyOf([earlier, sentBackFirst]).past, false)).toThrow(
      "the anchor is held to e2's first session that stood in epoch 2, and e2 has none",
    )
    expect(historyOf([earlier]).past).toEqual([])
    expect(historyOf([]).next).toBe(1)
  })

  it('lets a rehearsal judge its anchor against itself while the other series has no session that stood, since a rehearsal never counts', () => {
    const own = [aPastSession(1, false, 700)]
    const lent = heldAnchor('e1b-all', [aPastSession(1, false, 700)], true)
    expect(lent).toBeUndefined()
    expect(firstAnchor('e3', lent, own, now)).toEqual({ from: 'e3', numbers: now })
    expect(firstAnchor('e3', lent, [aPastSession(2, true, 900)], now)).toEqual({ from: 'e3', numbers: { timeToSellOutMs: 900 } })
    expect(firstAnchor('e3', heldAnchor('e1b-all', [aPastSession(1, true, 1100)], true), own, now)).toEqual({
      from: 'e1b-all',
      numbers: { timeToSellOutMs: 1100 },
    })
  })
})

describe('a past session read back from its summary', () => {
  it("carries its number, whether it stood, and its anchor's deciding numbers", () => {
    expect(pastSession(aSummary(2, false, { timeToSellOutMs: 900, winnersPurchaseP50Ms: null }))).toEqual({
      session: 2,
      epoch: 1,
      stood: true,
      traced: false,
      anchor: { timeToSellOutMs: 900, winnersPurchaseP50Ms: null },
      clocks: new Map(),
    })
  })

  it('carries whether it was traced, from the trace its summary names, and reads a summary from before the trace as untraced', () => {
    expect(pastSession(traced(2, [])).traced).toBe(true)
    expect(pastSession({ ...standing(2, []), settings: { trace: null } }).traced).toBe(false)
    expect(pastSession(standing(2, [])).traced).toBe(false)
  })

  it('carries the epoch its summary names, and reads a summary from before epochs as the first', () => {
    expect(pastSession({ ...standing(16, []), epoch: 2 }).epoch).toBe(2)
    expect(pastSession(standing(12, [])).epoch).toBe(1)
    expect(() => pastSession({ ...standing(16, []), epoch: '2' })).toThrow()
  })

  it('refuses an epoch that is not a whole number from 1 to the current one, and names the series and session', () => {
    for (const epoch of [0, 3, 1.5, '2', null]) {
      expect(() => pastSession({ ...standing(16, []), series: 'e2', epoch })).toThrow(
        `e2 session 16 names epoch ${JSON.stringify(epoch)}, and epochs run from 1 to 2`,
      )
    }
  })

  it('refuses a summary without its session number, its verdict or its anchor, so no number is reused and no reference is lost', () => {
    expect(() => pastSession(aSummary(null, false, now))).toThrow()
    expect(() => pastSession(aSummary(2, undefined, now))).toThrow()
    expect(() => pastSession(aSummary(2, false, { timeToSellOutMs: '900' }))).toThrow()
    expect(() => pastSession({ session: 2, runAgain: false })).toThrow()
  })
})

describe("the clock a run's clock is compared with", () => {
  it("is the same cell's clock in the series' first session that stood, so a cell that runs hotter than the anchor on its own load is held to itself", () => {
    const past = [
      standing(3, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(180), 'cell')]),
      sentBack(1, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(120), 'cell')]),
      standing(2, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(164), 'cell')]),
    ]
    expect(referenceFor(past, 'cell', naivePlan)).toEqual({ clock: 164, from: 'the same cell in session 2' })
  })

  it("takes the clock of a cell's last attempt", () => {
    const runs = [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, [anAttempt(noisyClock, true, 170), anAttempt([], true, 160)], 'cell')]
    expect(referenceFor([standing(1, runs)], 'cell', naivePlan)?.clock).toBe(160)
  })

  it("keeps a cell with the anchor's plan apart from the anchor", () => {
    const runs = [aRun(anchorPlan, usedAt(157), 'anchor'), aRun(anchorPlan, usedAt(151), 'cell')]
    expect(referenceFor([standing(1, runs)], 'cell', anchorPlan)?.clock).toBe(151)
  })

  it('reads a summary from before runs had roles as its anchor first and its cells after it', () => {
    const runs = [withoutRole(aRun(anchorPlan, usedAt(157))), withoutRole(aRun(anchorPlan, usedAt(151)))]
    expect(referenceFor([standing(1, runs)], 'cell', anchorPlan)?.clock).toBe(151)
  })

  it('holds a probe to the same probe in the first session that stood, like a cell', () => {
    const past = [
      standing(3, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(180), 'probe')]),
      sentBack(1, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(120), 'probe')]),
      standing(2, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(171), 'probe')]),
    ]
    expect(referenceFor(past, 'probe', naivePlan)).toEqual({ clock: 171, from: 'the same probe in session 2' })
  })

  it('takes no clock from a probe that stayed unusable in a session that stood, so a noisy probe never becomes the reference', () => {
    const past = [
      standing(1, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, [anAttempt(noisyClock, true, 190)], 'probe')]),
      standing(2, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(166), 'probe')]),
    ]
    expect(referenceFor(past, 'probe', naivePlan)).toEqual({ clock: 166, from: 'the same probe in session 2' })
  })

  it("holds an unsampled twin to its own clock, never to its sampled twin's, whose plan it shares but for the sampler", () => {
    const twin = unsampledRedisDrop(10_000, 1000)
    const sampled = dropPlan('redis', 10_000, 1000)
    const runs = [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(sampled, usedAt(171)), aRun(twin, usedAt(158), 'unsampled twin')]
    expect(referenceFor([standing(1, runs)], 'unsampled twin', twin)).toEqual({ clock: 158, from: 'the same unsampled twin in session 1' })
    expect(referenceFor([standing(1, runs)], 'cell', sampled)).toEqual({ clock: 171, from: 'the same cell in session 1' })
  })

  it("is always this session's first clean run for the closing anchor, whose clock, like its numbers, is judged within the evening", () => {
    const runs = [aRun(anchorPlan, usedAt(163), 'anchor'), aRun(anchorPlan, usedAt(155), 'closing anchor')]
    expect(referenceFor([standing(1, runs)], 'closing anchor', anchorPlan)).toEqual({ clock: 149, from: "this session's first clean run" })
  })

  it("is none for a cell in a new series' first session, or while no session that stood has such a cell, so a light cell isn't held to the anchor, the heaviest cell", () => {
    expect(referenceFor([], 'cell', naivePlan)).toBeNull()
    expect(referenceFor([sentBack(1, [aRun(naivePlan, usedAt(120), 'cell')])], 'cell', naivePlan)).toBeNull()
    expect(referenceFor([standing(1, [aRun(anchorPlan, usedAt(150), 'anchor')])], 'cell', naivePlan)).toBeNull()
  })

  it('is the earliest session that stood with such a cell, so a cell added to a series later gets a reference once it has one', () => {
    const update = dropPlan('update', 20_000, 1000)
    const past = [
      standing(1, [aRun(anchorPlan, usedAt(163), 'anchor'), aRun(naivePlan, usedAt(164), 'cell')]),
      standing(2, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(update, usedAt(152), 'cell')]),
    ]
    expect(referenceFor(past, 'cell', update)).toEqual({ clock: 152, from: 'the same cell in session 2' })
    expect(referenceFor(past, 'cell', naivePlan)).toEqual({ clock: 164, from: 'the same cell in session 1' })
  })

  it('holds a cell to its past clock even before this session has a clean run, as in a rehearsal whose anchor was noisy', () => {
    const past = [pastSession(standing(1, [aRun(anchorPlan, usedAt(163), 'anchor'), aRun(naivePlan, usedAt(164), 'cell')]))]
    expect(clockReference(past, 'cell', naivePlan, undefined)).toEqual({ clock: 164, from: 'the same cell in session 1' })
  })

  it('never comes from a traced session, even one that stood first', () => {
    const past = [
      traced(1, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(140), 'cell')]),
      standing(2, [aRun(anchorPlan, usedAt(150), 'anchor'), aRun(naivePlan, usedAt(164), 'cell')]),
    ]
    expect(referenceFor(past, 'cell', naivePlan)).toEqual({ clock: 164, from: 'the same cell in session 2' })
  })

  it("is none for the anchor, the session's first run, which is judged against itself and never against another evening", () => {
    const past = [pastSession(standing(1, [aRun(anchorPlan, usedAt(163), 'anchor')]))]
    expect(clockReference(past, 'anchor', anchorPlan, undefined)).toBeNull()
  })
})

describe('whether a session has to be run again', () => {
  it('compares an anchor that was used and gave its verdict with its reference', () => {
    const closing = { ...aRun(anchorPlan, usedAt(150)), numbers: { timeToSellOutMs: 3400 } }
    const drift = ["the anchor's timeToSellOutMs moved 13.3% from the opening anchor"]
    expect(judgedAnchor({ timeToSellOutMs: 3000 }, closing, 'the opening anchor')).toEqual({ numbers: { timeToSellOutMs: 3400 }, drift })
    expect(anchorReasons(judgedAnchor({ timeToSellOutMs: 3000 }, { ...closing, numbers: { timeToSellOutMs: 3200 } }, 'the opening anchor'))).toEqual([])
  })

  it('takes no drift from an anchor that stayed unusable or gave the wrong verdict, keeps its numbers, and says why', () => {
    const unusable = { ...aRun(anchorPlan, [anAttempt(noisy)]), numbers: { timeToSellOutMs: 9000 } }
    const why = `it stayed unusable after its retries: ${noisy.join('; ')}`
    expect(judgedAnchor({ timeToSellOutMs: 3000 }, unusable, "e1b's first session")).toEqual({ numbers: { timeToSellOutMs: 9000 }, why })
    const wrong = { ...aRun(anchorPlan, [anAttempt([], false)]), numbers: { timeToSellOutMs: 3000 } }
    expect(anchorReasons(judgedAnchor({ timeToSellOutMs: 3000 }, wrong, 'the opening anchor'))).toEqual(["it gave a verdict that isn't its approach's"])
  })

  it('lists the cells after the one that sent it back, and the closing anchor when it did not run', () => {
    const update = dropPlan('update', 20_000, 1000)
    expect(
      skippedRuns({ cellPlans: [naivePlan, update, anchorPlan], cellsRan: 1, anchor: anchorPlan, closingRan: false, probePlans: [], probesRan: 0 }),
    ).toEqual([
      { role: 'cell', plan: update },
      { role: 'cell', plan: anchorPlan },
      { role: 'closing anchor', plan: anchorPlan },
    ])
    expect(skippedRuns({ cellPlans: [naivePlan, update], cellsRan: 2, anchor: anchorPlan, closingRan: true, probePlans: [], probesRan: 0 })).toEqual([])
  })

  it('lists a skipped unsampled twin under its own role', () => {
    const twin = unsampledRedisDrop(10_000, 1000)
    expect(skippedRuns({ cellPlans: [naivePlan, twin], cellsRan: 1, anchor: anchorPlan, closingRan: true, probePlans: [], probesRan: 0 })).toEqual([
      { role: 'unsampled twin', plan: twin },
    ])
  })

  it('lists the probes after the closing anchor, and the ones after a probe that sent it back', () => {
    const probe = dropPlan('update', 20_000, 1000)
    expect(skippedRuns({ cellPlans: [naivePlan], cellsRan: 0, anchor: anchorPlan, closingRan: false, probePlans: [probe], probesRan: 0 })).toEqual([
      { role: 'cell', plan: naivePlan },
      { role: 'closing anchor', plan: anchorPlan },
      { role: 'probe', plan: probe },
    ])
    expect(skippedRuns({ cellPlans: [naivePlan], cellsRan: 1, anchor: anchorPlan, closingRan: true, probePlans: [probe, naivePlan], probesRan: 1 })).toEqual([
      { role: 'probe', plan: naivePlan },
    ])
  })

  it('stands only when both anchors held and every run was used and gave its verdict', () => {
    const run = aRun(naivePlan, usedAt(150))
    const held = { numbers: { timeToSellOutMs: 3000 }, drift: [] }
    expect(runsAgain(held, held, [run, run])).toBe(false)
    expect(runsAgain(held, null, [run])).toBe(false)
    expect(runsAgain({ numbers: { timeToSellOutMs: 3600 }, drift: ["the anchor's timeToSellOutMs moved 20.0% from e1b's first session"] }, null, [run])).toBe(
      true,
    )
    expect(
      runsAgain(held, { numbers: { timeToSellOutMs: 3400 }, drift: ["the anchor's timeToSellOutMs moved 13.3% from the opening anchor"] }, [run, run]),
    ).toBe(true)
    expect(runsAgain(held, { numbers: { timeToSellOutMs: 3000 }, why: "it gave a verdict that isn't its approach's" }, [run, run])).toBe(true)
    expect(runsAgain(held, held, [run, aRun(naivePlan, [anAttempt(noisy)])])).toBe(true)
  })

  it('runs the probes only after a closing anchor that held, or after any in a rehearsal, and says why when the closing anchor sent the session back', () => {
    const held = { numbers: { achieved: 214 }, drift: [] }
    const drifted = { numbers: { achieved: 160 }, drift: ["the anchor's achieved moved -25.2% from the opening anchor"] }
    expect(afterClosing(held, false)).toEqual({ runProbes: true })
    expect(afterClosing(drifted, false)).toEqual({
      runProbes: false,
      sentBack: "the closing anchor sends this session back: the anchor's achieved moved -25.2% from the opening anchor",
    })
    expect(afterClosing(drifted, true)).toEqual({ runProbes: true })
    expect(afterClosing(null, false)).toEqual({ runProbes: false })
  })

  it('stands when only a probe stayed unusable, and not when a probe gave the wrong verdict', () => {
    const run = aRun(naivePlan, usedAt(150))
    const held = { numbers: { timeToSellOutMs: 3000 }, drift: [] }
    expect(runsAgain(held, held, [run, aRun(naivePlan, [anAttempt(noisy), anAttempt(noisy)], 'probe')])).toBe(false)
    expect(runsAgain(held, held, [run, aRun(naivePlan, [anAttempt([], false)], 'probe')])).toBe(true)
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

  it('is nothing for naive below the default pool that sold exactly its stock, and the wrong verdict for naive at the default pool that did, named or not', () => {
    const soldExactly = (plan: DropPlan) => {
      const verdict = aVerdict(false)
      return aRun(plan, [{ ...anAttempt([]), verdictAsExpected: verdictAsExpected(plan, aJudgedRun(verdict)), verdict: reportedVerdict(verdict) }])
    }
    const wrong = "it gave a verdict that isn't its approach's"
    expect(whySentBack(soldExactly(dropPlan('naive', 2500, 1000, 1)))).toBeUndefined()
    expect(whySentBack(soldExactly(dropPlan('naive', 2500, 1000, 20)))).toBe(wrong)
    expect(whySentBack(soldExactly(dropPlan('naive', 2500, 1000)))).toBe(wrong)
  })

  it('is nothing for an unsampled twin that stayed unusable, which only measures the sampler, but its wrong verdict still is', () => {
    const twin = unsampledRedisDrop(10_000, 1000)
    expect(cellRole(twin)).toBe('unsampled twin')
    expect(cellRole(dropPlan('redis', 10_000, 1000))).toBe('cell')
    expect(whySentBack(aRun(twin, [anAttempt(noisy), anAttempt(noisy)], 'unsampled twin'))).toBeUndefined()
    expect(whySentBack(aRun(twin, [anAttempt([], false)], 'unsampled twin'))).toBe("it gave a verdict that isn't its approach's")
  })

  it("is nothing for a probe that stayed unusable, which is recorded without costing the session, but a probe's wrong verdict still is", () => {
    expect(whySentBack(aRun(naivePlan, [anAttempt(noisy), anAttempt(noisy)], 'probe'))).toBeUndefined()
    expect(whySentBack(aRun(naivePlan, [anAttempt([], false)], 'probe'))).toBe("it gave a verdict that isn't its approach's")
  })

  it('is the wrong verdict first, since that may be a bug rather than noise', () => {
    expect(whySentBack(aRun(naivePlan, [anAttempt(noisy, false)]))).toBe("it gave a verdict that isn't its approach's")
  })

  it("names the constraints that refused writes, and the checker's verdict too when that isn't the approach's either", () => {
    const refusing = { refusedWrites: 2, refusedConstraints: ['reservations_confirmed_before_expiry', 'reservations_expired_at_or_after_expiry'] }
    const refused = 'a write was refused by reservations_confirmed_before_expiry, reservations_expired_at_or_after_expiry'

    expect(whySentBack(aRun(naivePlan, [{ ...anAttempt([]), ...refusing }]))).toBe(refused)
    expect(whySentBack(aRun(naivePlan, [{ ...anAttempt([], false), ...refusing }]))).toBe(`${refused}; it gave a verdict that isn't its approach's`)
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
    const { ran: cells, sentBack } = await runsUntilSentBack([naivePlan, update, anchorPlan], runInOrder(ran), false)
    expect(cells).toHaveLength(2)
    expect(ran).toEqual([JSON.stringify(naivePlan), JSON.stringify(update)])
    expect(sentBack).toBe(`${JSON.stringify(update)} sends this session back: it stayed unusable after its retries: ${noisy.join('; ')}`)
  })

  it('all run in a rehearsal, which nothing sends back', async () => {
    const ran: string[] = []
    const { ran: cells, sentBack } = await runsUntilSentBack([naivePlan, update, anchorPlan], runInOrder(ran), true)
    expect(cells).toHaveLength(3)
    expect(sentBack).toBeUndefined()
  })
})

describe('a traced session', () => {
  it("never holds a series' anchor, which comes from its first untraced session that stood", () => {
    const past = [aPastSession(1, true, 700, true), aPastSession(2, true, 900)]

    expect(referenceAnchor(past, now)).toEqual({ timeToSellOutMs: 900 })
    expect(heldAnchor('e2', past, false)).toEqual({ from: 'e2', numbers: { timeToSellOutMs: 900 } })
    expect(() => heldAnchor('e2', [aPastSession(1, true, 700, true)], false)).toThrow(
      "the anchor is held to e2's first session that stood in epoch 2, and e2 has none",
    )
  })

  it('is refused for a series with no untraced session that stood, which it would otherwise judge against itself', () => {
    expect(traceRefusal('e2', [aPastSession(1, true, 700)])).toBeUndefined()
    const refusal =
      "e2 has no untraced session that stood in epoch 2, and a traced session never holds a series' anchor or its cells' clocks, so trace a later one"
    expect(traceRefusal('e2', [aPastSession(1, false, 700), aPastSession(2, true, 900, true)])).toBe(refusal)
    expect(traceRefusal('e2', [])).toBe(refusal)
  })
})

describe("a session's command line", () => {
  it('takes a series, then --rehearsal and --trace in any order', () => {
    expect(sessionOptions(['e2'])).toEqual({ name: 'e2', rehearsal: false, traced: false })
    expect(sessionOptions(['e2', '--trace'])).toEqual({ name: 'e2', rehearsal: false, traced: true })
    expect(sessionOptions(['--trace', 'e2', '--rehearsal'])).toEqual({ name: 'e2', rehearsal: true, traced: true })
  })

  it('refuses a missing series, a second one or a flag it has no use for', () => {
    const refused = [[], ['--trace'], ['e2', 'e4'], ['e2', '--traced'], ['e2', '--trace=on']]
    for (const args of refused) expect(() => sessionOptions(args)).toThrow('usage: session/main.ts')
  })
})

describe('the attempts at a run', () => {
  it('stop at the first clean attempt', () => {
    expect(tryAgain('cell', [anAttempt(noisy), anAttempt([])], 3)).toBe(false)
  })

  it('try a noisy run again until the retries are spent', () => {
    expect(tryAgain('cell', [anAttempt(noisy)], 3)).toBe(true)
    expect(tryAgain('cell', [anAttempt(noisy), anAttempt(noisy), anAttempt(noisy), anAttempt(noisy)], 3)).toBe(false)
  })

  it("stop at a verdict that isn't its approach's or a refused write, even when the run was noisy, so a retry can't hide a broken approach", () => {
    expect(tryAgain('cell', [anAttempt(noisy, false)], 3)).toBe(false)
    expect(tryAgain('cell', [{ ...anAttempt(noisy), refusedWrites: 1, refusedConstraints: ['reservations_confirmed_before_expiry'] }], 3)).toBe(false)
  })

  it('run a probe once, even with a problem that runs a cell again', () => {
    expect(tryAgain('probe', [anAttempt(noisy)], 3)).toBe(false)
    expect(tryAgain('cell', [anAttempt(noisy)], 3)).toBe(true)
  })
})

describe("a session's settle lines", () => {
  it('counts the redis runs whose settle line never showed, which record why instead of their reconciler figures', () => {
    const settled = aSettledDrop()
    const missing = 'no worker logged how the slots of drop 1 settled within 3000 ms of the drop settling'
    const withLine = (reconciler: Attempt['reconciler']) => aRun(naivePlan, [{ ...anAttempt([]), ...(reconciler !== undefined && { reconciler }) }])
    expect(missingSettleLines([withLine(settled), withLine(missing), withLine(missing), withLine(undefined)])).toBe(2)
  })
})

describe("a session's sampler pairs", () => {
  const sampled = dropPlan('redis', 10_000, 1000)
  const unsampled = unsampledRedisDrop(10_000, 1000)
  const aDropRun = (plan: DropPlan, timeToSellOutMs: number, othersCoresMean: number, used = true) => ({
    ...aRun(plan, [{ ...anAttempt(used ? [] : noisy), quiet: aQuietRun({ othersCoresMean, outsideVmMeanPercent: 3.4 }) }], cellRole(plan)),
    plan,
    used,
    measured: { kind: 'drop' as const, metrics: { timeToSellOutMs, purchase: { held: summarize([140]), toldNo: summarize([610]) } } },
  })
  const side = (runs: number, used: number, timeToSellOutMs: number | null, othersCoresMean: number | null) => ({
    runs,
    used,
    timeToSellOutMs,
    winnersPurchaseP50Ms: used === 0 ? null : 140,
    losersPurchaseP99Ms: used === 0 ? null : 610,
    othersCoresMean,
    outsideVmMeanPercent: used === 0 ? null : 3.4,
  })

  it('give each side of an ABBA pair the means of its used runs, apart from every other run', () => {
    const runs = [
      aDropRun(dropPlan('update', 10_000, 1000), 3000, 0.1),
      aDropRun(sampled, 610, 0.3),
      aDropRun(unsampled, 590, 0.2),
      aDropRun(unsampled, 570, 0.2),
      aDropRun(sampled, 630, 0.5),
    ]
    expect(samplerPairs(runs)).toEqual([{ approach: 'redis', burst: 10_000, sampled: side(2, 2, 620, 0.4), unsampled: side(2, 2, 580, 0.2) }])
  })

  it('leave an unusable run out of its side, give a side with none used no means, and report none in a series without a pair', () => {
    expect(samplerPairs([aDropRun(sampled, 610, 0.3), aDropRun(sampled, 900, 0.9, false), aDropRun(unsampled, 590, 0.2, false)])).toEqual([
      { approach: 'redis', burst: 10_000, sampled: side(2, 1, 610, 0.3), unsampled: side(1, 0, null, null) },
    ])
    expect(samplerPairs([aDropRun(sampled, 610, 0.3)])).toEqual([])
  })
})

describe("a series' capacities", () => {
  const aCell = (rate: number, sustained: boolean, achieved: number, databaseConnections?: number) => ({
    plan: capacityPlan('update', rate, databaseConnections),
    role: 'cell' as const,
    used: true,
    measured: { kind: 'capacity' as const, metrics: { offered: rate, achieved, sustained } },
  })

  it("give each line the highest step below the first one it didn't sustain and the highest rate it achieved, in the same order every session", () => {
    const runs = [
      aCell(400, true, 398, 64),
      aCell(800, false, 420),
      aCell(100, true, 100),
      aCell(400, false, 380),
      aCell(200, true, 199),
      aCell(1600, true, 1590),
      aCell(400, true, 399, 8),
    ]
    expect(capacities(runs)).toEqual([
      { approach: 'update', databaseConnections: 8, sustained: 400, ceiling: 399 },
      { approach: 'update', databaseConnections: 20, sustained: 200, ceiling: 1590 },
      { approach: 'update', databaseConnections: 64, sustained: 400, ceiling: 398 },
    ])
    expect(capacities(runs.toReversed())).toEqual(capacities(runs))
  })

  it('count only cells that were used, and leave the probes out, since no anchor brackets them', () => {
    const probe = (used: boolean) => ({ ...aCell(6400, true, 6300), role: 'probe' as const, used })
    const unused = { ...aCell(1600, true, 1590), used: false }
    expect(capacities([aCell(800, true, 799), unused, probe(true), probe(false)])).toEqual([
      { approach: 'update', databaseConnections: 20, sustained: 800, ceiling: 799 },
    ])
  })

  it('report each probe on its own, with whether it was used, in the order it ran', () => {
    const probe = (rate: number, achieved: number, used: boolean) => ({ ...aCell(rate, false, achieved), role: 'probe' as const, used })
    expect(probeReadings([aCell(3200, true, 3190), probe(6400, 2922, true), probe(12_800, 2164, false)])).toEqual([
      { approach: 'update', databaseConnections: 20, offered: 6400, achieved: 2922, sustained: false, used: true },
      { approach: 'update', databaseConnections: 20, offered: 12_800, achieved: 2164, sustained: false, used: false },
    ])
  })

  it('leave out the anchors, and give a line that sustained nothing no sustained rate', () => {
    const anchor = { ...aCell(1600, false, 364), role: 'anchor' as const }
    expect(capacities([anchor, aCell(1600, false, 364)])).toEqual([{ approach: 'update', databaseConnections: 20, sustained: null, ceiling: 364 }])
  })
})

describe("a session's fault readings", () => {
  const phase = { requests: { count: 10_400, errorShare: 0.01, busyShare: 0.02, rejected: 0 }, undecidedShare: 0, latency: summarize([12, 40]) }
  const phases = { all: phase, before: phase, during: null, after: phase, scheduleLagP99Ms: { before: 31.5, during: 12.25, after: 4.5 } }
  const killed = { ...dropPlan('redis', 10_000, 1000), fault: 'worker-killed' as const }
  const baseline = { ...dropPlan('update', 10_000, 1000), proxied: true as const }
  const requests = { count: 12_000, errorShare: 0.02, busyShare: 0.01, rejected: 0 }
  const faultRun = (plan: DropPlan, attempt: Attempt) => ({ ...aRun(plan, [attempt]), plan, measured: { kind: 'drop' as const, metrics: { requests } } })

  it("give each used disturbed run its windows, how late the injector sent each kill and start and how long Docker took, its whole-run requests with pays, its phases, takeover gaps, Redis's recoveries, the reconciler's load, orphans and conflicts, and the checker's stuck figures", () => {
    const faultLog = aFaultLog({
      downtimes: [
        aDowntime({ keeper: { pid: 41, statementRunning: false, takenOverAfterMs: 203 } }),
        aDowntime({ keeper: { pid: 42, statementRunning: true, takenOverAfterMs: null } }),
      ],
    })
    const verdict = {
      ...reportedVerdict(aVerdict(false)),
      stuck: 2,
      longestOverdueMs: 310,
      longestSlotOutMs: 10_400,
      unknownOutcomes: 1,
      recoveries: [{ answerSentAt: 600, heldInSet: 990, missing: 0, matchedAfterMs: 512, committedInLostWindow: null }],
    }
    const reconciler = aSettledDrop({ loads: { count: 2, totalMs: 30, longestMs: 18, failed: 0 }, orphans: { givenBack: 1, foundHeld: 2 }, conflicts: 3 })
    const faultWindow = { startedAt: 1000, endedAt: 6900 }
    const planned = { startedAt: 200, endedAt: 10_200 }
    const attempt = { ...anAttempt([]), verdict, faultLog, faultWindow, phases, reconciler }

    expect(
      faultReadings([faultRun(killed, attempt), faultRun(baseline, { ...anAttempt([]), faultWindow: planned, phases, reconciler: 'no worker logged it' })]),
    ).toEqual([
      {
        plan: killed,
        violations: 0,
        faultWindow,
        landed: { startedAt: 1020, endedAt: 6900 },
        landings: [
          {
            container: 'szechuan-lab-worker-1',
            checksLateMs: -100,
            lookupMs: null,
            killSentLateMs: 2,
            killDockerMs: 18,
            startSentLateMs: 1,
            startDockerMs: 39,
          },
          {
            container: 'szechuan-lab-worker-1',
            checksLateMs: -100,
            lookupMs: null,
            killSentLateMs: 2,
            killDockerMs: 18,
            startSentLateMs: 1,
            startDockerMs: 39,
          },
        ],
        requests,
        phases,
        takeoverGapsMs: [203, null],
        matchedAfterMs: [512],
        longestLoadMs: 18,
        stuck: 2,
        longestOverdueMs: 310,
        longestSlotOutMs: 10_400,
        orphans: { givenBack: 1, foundHeld: 2 },
        conflicts: 3,
        unknownOutcomes: 1,
        room: null,
      },
      {
        plan: baseline,
        violations: 0,
        faultWindow: planned,
        landed: null,
        landings: [],
        requests,
        phases,
        takeoverGapsMs: [],
        matchedAfterMs: [],
        longestLoadMs: null,
        stuck: 0,
        longestOverdueMs: 0,
        longestSlotOutMs: null,
        orphans: null,
        conflicts: null,
        unknownOutcomes: 0,
        room: null,
      },
    ])
  })

  it("give a kill whose victim kept no drop, an API or a counter approach's worker, no takeover gap", () => {
    const apiKilled = { ...dropPlan('queue', 10_000, 1000), fault: 'api-killed' as const }
    const workerKilled = { ...dropPlan('update', 10_000, 1000), fault: 'worker-killed' as const }
    const readings = faultReadings([
      faultRun(apiKilled, { ...anAttempt([]), faultLog: aFaultLog({ fault: 'api-killed', downtimes: [aDowntime({ container: 'szechuan-lab-api-1' })] }) }),
      faultRun(workerKilled, { ...anAttempt([]), faultLog: aFaultLog({ downtimes: [aDowntime(), aDowntime({ container: 'szechuan-lab-worker-2' })] }) }),
    ])
    expect(readings.map(({ takeoverGapsMs }) => takeoverGapsMs)).toEqual([[], []])
  })

  it('leave out runs that were not used and runs with no fault and no proxy, such as the anchor and the naive control', () => {
    expect(
      faultReadings([
        faultRun(killed, anAttempt(['the clock moved'])),
        faultRun(dropPlan('update', 10_000, 1000), anAttempt([])),
        faultRun(dropPlan('naive', 10_000, 1000), anAttempt([], false)),
      ]),
    ).toEqual([])
  })
})
