import { describe, expect, it } from 'vitest'
import type { SlotChange } from '../src/replay.ts'
import { checkSlotReturns } from '../src/slot-returns.ts'
import type { SlotSample, SlotSampling } from '../src/slot-samples.ts'

const stock = 2
const t0 = Date.UTC(2026, 9, 28, 12)

const sampleAt = (at: number, free: number[] = [1, 2], pending: [number, number][] = []): SlotSample => ({ at, free: new Set(free), pending: new Map(pending) })

function sampling(seconds: number, state: (at: number) => { free: number[]; pending?: [number, number][] }): SlotSampling {
  const samples = Array.from({ length: seconds * 10 + 1 }, (_, index) => {
    const at = t0 + index * 100
    const { free, pending } = state(at)
    return sampleAt(at, free, pending)
  })
  return { from: t0, to: t0 + seconds * 1000, samples }
}

const change = (slot: number, seconds: number, live: boolean): SlotChange => ({ slot, at: new Date(t0 + seconds * 1000), live })

describe('slots coming back to the set', () => {
  const outTwoSamples = 'slot 1 was still out of the set two samples after its release'
  const claimedBeforeRelease = t0 + 999
  const claimFrom = (ms: number) => (at: number) => (at >= t0 + ms ? claimedBeforeRelease : undefined)
  const claimedFrom = (claimSeen: (at: number) => number | undefined, insertedAt = 1.35) =>
    checkSlotReturns(
      stock,
      sampling(3, (at) => {
        const claim = at < t0 + 1400 ? claimSeen(at) : undefined
        return { free: at < t0 + 1000 || at >= t0 + 1400 ? [1, 2] : [2], pending: claim === undefined ? [] : [[1, claim]] }
      }),
      [change(1, 0, true), change(1, 1, false), change(1, insertedAt, true)],
      false,
      [],
    )
  const inversionBetween = (laterMs: number, earlierMs: number) => ({
    kind: 'inversion',
    atMicros: (t0 + laterMs) * 1000,
    byMicros: (laterMs - earlierMs) * 1000,
    resolutionUs: 1000,
  })

  it('passes a release whose slot is back by the next sample', () => {
    const returns = checkSlotReturns(
      stock,
      sampling(3, (at) => ({ free: at < t0 + 1050 ? [2] : [1, 2] })),
      [change(1, 0, true), change(1, 1, false)],
      false,
      [],
    )

    expect(returns.violations).toEqual([])
  })

  it('catches a release whose slot is still out two samples later, the way a release without its SADD looks', () => {
    const returns = checkSlotReturns(
      stock,
      sampling(3, (at) => ({ free: at < t0 + 1250 ? [2] : [1, 2] })),
      [change(1, 0, true), change(1, 1, false)],
      false,
      [],
    )

    expect(returns.violations.map((violation) => violation.message)).toEqual(['slot 1 was still out of the set two samples after its release'])
  })

  it('gives a release out for exactly two samples its first one, which a step back could have put after the release, and gives three nothing', () => {
    const outUntil = (ms: number) =>
      checkSlotReturns(
        stock,
        sampling(3, (at) => ({ free: at < t0 + ms ? [2] : [1, 2] })),
        [change(1, 0, true), change(1, 1, false)],
        false,
        [],
      )

    expect(outUntil(1250).violations.map((violation) => violation.clockCauses)).toEqual([
      [{ kind: 'inversion', atMicros: (t0 + 1000) * 1000, byMicros: -100_000, resolutionUs: 1000 }],
    ])
    expect(outUntil(1350).violations.map((violation) => violation.clockCauses)).toEqual([undefined])
  })

  it('gives a release floored a few milliseconds before the sample that first saw it the two whole-millisecond stamps', () => {
    const returns = checkSlotReturns(
      stock,
      sampling(1, (at) => ({ free: at === t0 + 100 || at === t0 + 200 ? [2] : [1, 2] })),
      [change(1, 0, true), change(1, 0.098, false)],
      false,
      [],
    )

    expect(returns.violations.map((violation) => violation.clockCauses)).toEqual([
      [{ kind: 'inversion', atMicros: (t0 + 98) * 1000, byMicros: -2000, resolutionUs: 1000 }],
    ])
  })

  it("follows a slot's changes in commit order, so a release and an insert a step back stamped before it are applied together", () => {
    const returns = checkSlotReturns(
      stock,
      sampling(3, () => ({ free: [2] })),
      [change(1, 0, true), change(1, 1, false), change(1, 0.984, true)],
      false,
      [],
    )

    expect(returns.violations).toEqual([])
    expect(returns.longestOutMs).toBe(0)
  })

  it('gives a release whose slot was already claimed, with a stamp before the release, when it went out that claim and the release, for a step back to explain', () => {
    expect(claimedFrom(claimFrom(1100)).violations).toEqual([{ invariant: 'I2', message: outTwoSamples, clockCauses: [inversionBetween(999, 1000)] }])
  })

  it('gives a release whose early claim showed up at its second sample that claim and the first sample, and gives a claim first seen at the third nothing', () => {
    expect(claimedFrom(claimFrom(1200)).violations).toEqual([{ invariant: 'I2', message: outTwoSamples, clockCauses: [inversionBetween(999, 1100)] }])
    expect(claimedFrom(claimFrom(1300)).violations).toEqual([{ invariant: 'I2', message: outTwoSamples }])
  })

  it('keeps the first early claim it saw when another early claim shows up at the second sample', () => {
    const changingClaim = (at: number) => (at >= t0 + 1200 ? t0 + 995 : at >= t0 + 1100 ? claimedBeforeRelease : undefined)

    expect(claimedFrom(changingClaim).violations.map((violation) => violation.clockCauses)).toEqual([[inversionBetween(999, 1000)]])
  })

  it('lists every cause one step could have produced for a release out exactly two samples and closed by its insert: the early claim, the first sample, and the second sample against the insert', () => {
    expect(claimedFrom(claimFrom(1100), 1.25).violations).toEqual([
      { invariant: 'I2', message: outTwoSamples, clockCauses: [inversionBetween(999, 1000), inversionBetween(1000, 1100), inversionBetween(1200, 1250)] },
    ])
    expect(claimedFrom(() => undefined, 1.25).violations).toEqual([
      { invariant: 'I2', message: outTwoSamples, clockCauses: [inversionBetween(1000, 1100), inversionBetween(1200, 1250)] },
    ])
  })

  it('passes a pop that the API gave back after waiting 5 s for a connection, which two samples would have failed', () => {
    const popped = t0 + 500
    const returns = checkSlotReturns(
      stock,
      sampling(7, (at) => (at >= popped && at < popped + 5000 ? { free: [2], pending: [[1, popped]] } : { free: [1, 2] })),
      [],
      false,
      [],
    )

    expect(returns.violations).toEqual([])
    expect(returns.longestOutMs).toBe(5000)
  })

  it('catches a pop that is not given back within the longest a purchase may take', () => {
    const popped = t0 + 500
    const returns = checkSlotReturns(
      stock,
      sampling(10, (at) => (at >= popped && at < popped + 8000 ? { free: [2], pending: [[1, popped]] } : { free: [1, 2] })),
      [],
      false,
      [],
    )

    expect(returns.violations).toEqual([
      {
        invariant: 'I2',
        message: 'slot 1 was popped and not given back for 8.0 s, longer than a purchase may take',
        clockCauses: [{ kind: 'overrun', atMicros: (t0 + 8500) * 1000, byMicros: 1_000_000, withinMs: 7000, resolutionUs: 1000 }],
      },
    ])
  })

  it('gives a pop claimed again a millisecond past the longest a purchase may take the whole-millisecond overrun', () => {
    const popped = t0 + 500
    const reclaimed = popped + 7001
    const returns = checkSlotReturns(
      stock,
      sampling(8, (at) => ({ free: at >= popped ? [2] : [1, 2], pending: at >= reclaimed ? [[1, reclaimed]] : at >= popped ? [[1, popped]] : [] })),
      [],
      false,
      [],
    )

    expect(returns.violations.map((violation) => violation.clockCauses)).toEqual([
      [{ kind: 'overrun', atMicros: reclaimed * 1000, byMicros: 1000, withinMs: 7000, resolutionUs: 1000 }],
    ])
  })

  it("reports a pop nobody gave back, out past the reconciler's bound in a run without faults, once for each bound it broke, each with its own cause", () => {
    const popped = t0 + 490
    const returns = checkSlotReturns(
      stock,
      sampling(13, (at) => (at >= popped && at < t0 + 12_500 ? { free: [2], pending: [[1, popped]] } : { free: [1, 2] })),
      [],
      false,
      [],
    )

    expect(returns.violations).toEqual([
      {
        invariant: 'I2',
        message: 'slot 1 was popped and not given back for 12.0 s, longer than a purchase may take',
        clockCauses: [{ kind: 'overrun', atMicros: (t0 + 12_500) * 1000, byMicros: 5_010_000, withinMs: 7000, resolutionUs: 1000 }],
      },
      {
        invariant: 'I2',
        message: "slot 1 was out of the set for 12.0 s, longer than the reconciler's bound",
        clockCauses: [{ kind: 'overrun', atMicros: (t0 + 12_500) * 1000, byMicros: 10_000, withinMs: 12_000, resolutionUs: 1000 }],
      },
    ])
  })

  it("reports a re-pop that a step back stamped before the release, out past the reconciler's bound, by the release's rule and by the reconciler's", () => {
    const returns = checkSlotReturns(
      stock,
      sampling(14, (at) => ({
        free: at < t0 + 1000 || at >= t0 + 13_100 ? [1, 2] : [2],
        pending: at >= t0 + 1100 && at < t0 + 13_100 ? [[1, claimedBeforeRelease]] : [],
      })),
      [change(1, 0, true), change(1, 1, false)],
      false,
      [],
    )

    expect(returns.violations).toEqual([
      { invariant: 'I2', message: outTwoSamples, clockCauses: [inversionBetween(999, 1000)] },
      {
        invariant: 'I2',
        message: "slot 1 was out of the set for 12.1 s, longer than the reconciler's bound",
        clockCauses: [{ kind: 'overrun', atMicros: (t0 + 13_100) * 1000, byMicros: 100_000, withinMs: 12_000, resolutionUs: 1000 }],
      },
    ])
  })

  it('ignores a pop whose insert committed, however long the insert took', () => {
    const popped = t0 + 500
    const returns = checkSlotReturns(
      stock,
      sampling(8, (at) => (at < popped ? { free: [1, 2] } : at < t0 + 6500 ? { free: [2], pending: [[1, popped]] } : { free: [2] })),
      [change(1, 6.5, true)],
      false,
      [],
    )

    expect(returns.violations).toEqual([])
  })

  it('catches a slot that leaves the set with no release and no claim, unless faults were injected', () => {
    const state = (at: number) => ({ free: at >= t0 + 1000 && at < t0 + 2000 ? [2] : [1, 2] })

    expect(checkSlotReturns(stock, sampling(3, state), [], false, []).violations).toEqual([
      { invariant: 'I2', message: 'slot 1 left the set with no release and no claim in a run without faults' },
    ])
    expect(checkSlotReturns(stock, sampling(3, state), [], true, []).violations).toEqual([])
  })

  it('gives a slot seen out with no claim just before its insert committed the two readings, for a step back to explain', () => {
    const returns = checkSlotReturns(
      stock,
      sampling(3, (at) => ({ free: at >= t0 + 1000 ? [2] : [1, 2] })),
      [change(1, 1.05, true)],
      false,
      [],
    )

    expect(returns.violations).toEqual([
      {
        invariant: 'I2',
        message: 'slot 1 left the set with no release and no claim in a run without faults',
        clockCauses: [{ kind: 'inversion', atMicros: (t0 + 1000) * 1000, byMicros: -50_000, resolutionUs: 1000 }],
      },
    ])
  })

  it('treats a claim left pending from before a release as stale, not as a pop that started back then', () => {
    const popped = t0 + 100
    const returns = checkSlotReturns(
      stock,
      sampling(3, (at) => (at < t0 + 1050 ? { free: [2], pending: [[1, popped]] } : { free: [1, 2] })),
      [change(1, 0.2, true), change(1, 1, false)],
      false,
      [],
    )

    expect(returns.violations).toEqual([])
  })

  it('holds a slot taken and released between two samples to the release bound, not to the pop it began with', () => {
    const popped = t0 + 450
    const returns = checkSlotReturns(
      stock,
      sampling(3, (at) =>
        at < popped ? { free: [1, 2] } : at < t0 + 600 ? { free: [2], pending: [[1, popped]] } : at < t0 + 1500 ? { free: [2] } : { free: [1, 2] },
      ),
      [change(1, 0.52, true), change(1, 0.54, false)],
      false,
      [],
    )

    expect(returns.violations.map((violation) => violation.message)).toEqual(['slot 1 was still out of the set two samples after its release'])
  })

  it('times a slot popped again between two samples from the newer claim, not from the one that gave it back', () => {
    const returns = checkSlotReturns(
      stock,
      sampling(9, (at) =>
        at < t0 + 500
          ? { free: [1, 2] }
          : at < t0 + 600
            ? { free: [2], pending: [[1, t0 + 450]] }
            : at < t0 + 7500
              ? { free: [2], pending: [[1, t0 + 580]] }
              : { free: [1, 2] },
      ),
      [],
      false,
      [],
    )

    expect(returns.violations).toEqual([])
    expect(returns.longestOutMs).toBe(6920)
  })

  it('ends a release interval when a newer claim shows the slot was back in the set, not at the sample that saw the claim', () => {
    const returns = checkSlotReturns(
      stock,
      sampling(15, (at) => (at < t0 + 12_100 ? { free: [2] } : at < t0 + 12_400 ? { free: [2], pending: [[1, t0 + 12_020]] } : { free: [1, 2] })),
      [change(1, 0, true), change(1, 0.05, false)],
      true,
      [],
    )

    expect(returns.violations).toEqual([])
    expect(returns.longestOutMs).toBe(11_970)
  })

  it('settles a change in the same millisecond as a sample toward the slot being held, so a tie never makes a violation', () => {
    const releasedOnASample = checkSlotReturns(
      stock,
      sampling(3, (at) => ({ free: at >= t0 + 1000 && at < t0 + 1150 ? [2] : [1, 2] })),
      [change(1, 0.05, true), change(1, 1, false)],
      false,
      [],
    )
    const heldOnASample = checkSlotReturns(
      stock,
      sampling(3, (at) => ({ free: at < t0 + 500 ? [1, 2] : [2] })),
      [change(1, 0.5, true)],
      false,
      [],
    )

    expect(releasedOnASample.violations).toEqual([])
    expect(heldOnASample.violations).toEqual([])
  })

  it('treats a claim in the same millisecond as the release as the next pop, which only a claim made after the give-back can be', () => {
    const returns = checkSlotReturns(
      stock,
      sampling(3, (at) => ({ free: at < t0 + 50 ? [1, 2] : [2], pending: at >= t0 + 1100 && at < t0 + 1500 ? [[1, t0 + 1050]] : [] })),
      [change(1, 0.05, true), change(1, 1.05, false), change(1, 1.5, true)],
      false,
      [],
    )

    expect(returns.violations).toEqual([])
  })

  it('holds every run, faults or not, to the reconciler bound', () => {
    const outFor13s = (faults: boolean) =>
      checkSlotReturns(
        stock,
        sampling(15, (at) => ({ free: at < t0 + 13_500 ? [2] : [1, 2] })),
        [change(1, 0, true), change(1, 0.5, false)],
        faults,
        [],
      )
    const reconciler = {
      invariant: 'I2',
      message: "slot 1 was out of the set for 13.0 s, longer than the reconciler's bound",
      clockCauses: [{ kind: 'overrun', atMicros: (t0 + 13_500) * 1000, byMicros: 1_000_000, withinMs: 12_000, resolutionUs: 1000 }],
    }

    expect(outFor13s(true).violations).toEqual([reconciler])
    expect(outFor13s(false).violations).toEqual([{ invariant: 'I2', message: outTwoSamples }, reconciler])
  })
})

describe("a slot first missed after Redis's outage", () => {
  it("is held to the reconciler's bound from the outage's start, so a long outage can't hide how long the slot was gone", () => {
    const times = [...Array.from({ length: 11 }, (_, index) => index * 100), ...Array.from({ length: 25 }, (_, index) => 11_600 + index * 100)]
    const returns = checkSlotReturns(
      stock,
      { from: t0, to: t0 + 14_000, samples: times.map((ms) => sampleAt(t0 + ms, ms > 1000 && ms < 13_500 ? [2] : [1, 2])) },
      [],
      true,
      [{ downSince: t0 + 1000, answerSentAt: t0 + 11_500, answeredAt: t0 + 11_500, lostSince: null }],
    )

    expect(returns.sparse).toBeNull()
    expect(returns.violations.map((violation) => violation.message)).toEqual(["slot 1 was out of the set for 12.5 s, longer than the reconciler's bound"])
  })

  it('is timed from the sample that saw it when it went missing only after the samples had resumed', () => {
    const times = [...Array.from({ length: 11 }, (_, index) => index * 100), ...Array.from({ length: 160 }, (_, index) => 1600 + index * 100)]
    const returns = checkSlotReturns(
      stock,
      { from: t0, to: t0 + 17_500, samples: times.map((ms) => sampleAt(t0 + ms, ms >= 5000 && ms < 16_500 ? [2] : [1, 2])) },
      [],
      true,
      [{ downSince: t0 + 1000, answerSentAt: t0 + 1500, answeredAt: t0 + 1500, lostSince: null }],
    )

    expect(returns.violations).toEqual([])
    expect(returns.longestOutMs).toBe(11_500)
  })

  it('is timed from the sample that saw it when it went missing before the outage', () => {
    const times = Array.from({ length: 141 }, (_, index) => index * 100).filter((ms) => ms <= 5000 || ms >= 5600)
    const returns = checkSlotReturns(
      stock,
      { from: t0, to: t0 + 14_000, samples: times.map((ms) => sampleAt(t0 + ms, ms >= 1000 && ms < 13_500 ? [2] : [1, 2])) },
      [],
      true,
      [{ downSince: t0 + 5000, answerSentAt: t0 + 5500, answeredAt: t0 + 5500, lostSince: null }],
    )

    expect(returns.violations.map((violation) => violation.message)).toEqual(["slot 1 was out of the set for 12.5 s, longer than the reconciler's bound"])
  })
})

describe('the samples the release bound is judged by', () => {
  it('reports the longest gap in the window, whether the samples started late, stalled, or stopped before it ended', () => {
    const gapOf = (from: number, to: number, times: number[]) =>
      checkSlotReturns(stock, { from: t0 + from, to: t0 + to, samples: times.map((ms) => sampleAt(t0 + ms)) }, [], false, []).longestGapMs

    expect(gapOf(0, 400, [0, 100, 300, 400])).toBe(200)
    expect(gapOf(0, 350, [250, 350])).toBe(250)
    expect(gapOf(0, 350, [0, 100, 350])).toBe(250)
    expect(gapOf(0, 2000, [0, 100])).toBe(1900)
    expect(gapOf(0, 2000, [])).toBe(2000)
  })

  it('calls sparse samples too sparse to judge by in any run, faults or not, since the reconciler bound counts on them too', () => {
    const sparse = { from: t0, to: t0 + 1000, samples: [0, 1000].map((ms) => sampleAt(t0 + ms)) }
    const tooSparse = 'the slot sampler went 1000 ms without a sample, more than the one missed sample the release bound allows'

    expect(checkSlotReturns(stock, sparse, [], false, []).sparse).toBe(tooSparse)
    expect(checkSlotReturns(stock, sparse, [], true, []).sparse).toBe(tooSparse)
  })

  it('still reports what the sparse samples did see', () => {
    const returns = checkSlotReturns(
      stock,
      { from: t0, to: t0 + 3000, samples: [0, 100, 1500, 1600, 3000].map((ms) => sampleAt(t0 + ms, ms >= 100 && ms < 3000 ? [2] : [1, 2])) },
      [change(1, 0.05, true), change(1, 0.08, false)],
      false,
      [],
    )

    expect(returns.longestGapMs).toBe(1400)
    expect(returns.violations.map((violation) => violation.message)).toEqual(['slot 1 was still out of the set two samples after its release'])
  })
})

describe("the set's recovery after Redis restarts", () => {
  const outage = { downSince: t0 + 1000, answerSentAt: t0 + 1500, answeredAt: t0 + 1500, lostSince: t0 }
  const restarted = (
    free: (ms: number) => number[],
    changes: SlotChange[],
    pending: (ms: number) => [number, number][] = () => [],
    answer: Pick<typeof outage, 'answerSentAt' | 'answeredAt'> = outage,
  ) =>
    checkSlotReturns(
      stock,
      {
        from: t0,
        to: t0 + 3000,
        samples: [
          0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1600, 1700, 1800, 1900, 2000, 2100, 2200, 2300, 2400, 2500, 2600, 2700, 2800, 2900, 3000,
        ].map((ms) => sampleAt(t0 + ms, free(ms), pending(ms))),
      },
      changes,
      true,
      [{ ...outage, ...answer }],
    ).recoveries

  it('counts the held slots a lost AOF tail put back in the set, the holds committed in the lost window, and how long the set took to match Postgres again', () => {
    const backInTheSet = restarted((ms) => (ms < 200 || (ms >= 1600 && ms < 2200) ? [1, 2] : [2]), [change(1, 0.2, true)])

    expect(backInTheSet).toEqual([{ answerSentAt: t0 + 1500, heldInSet: 1, missing: 0, matchedAfterMs: 700, committedInLostWindow: 1 }])
  })

  it('calls the set recovered only at the first sample where every slot matches Postgres, not when the slots wrong at the first sample are right again', () => {
    const wrongLater = restarted((ms) => (ms < 200 || (ms >= 1600 && ms < 2000) ? [1, 2] : ms >= 2000 && ms < 2500 ? [] : [2]), [change(1, 0.2, true)])

    expect(wrongLater).toEqual([{ answerSentAt: t0 + 1500, heldInSet: 1, missing: 0, matchedAfterMs: 1000, committedInLostWindow: 1 }])
  })

  it('counts a slot released during the outage as missing, since its give-back may have failed, and never as on its way back', () => {
    const releasedInTheOutage = restarted((ms) => (ms < 100 ? [1, 2] : [1]), [change(2, 0.1, true), change(2, 1.05, false)])

    expect(releasedInTheOutage).toMatchObject([{ heldInSet: 0, missing: 1, matchedAfterMs: null }])
  })

  it("times the recovery from the start of the poll Redis answered, and counts a slot released before that poll's answer as missing", () => {
    const answer = { answerSentAt: t0 + 1500, answeredAt: t0 + 1650 }
    const released = [change(2, 0.1, true), change(2, 1.56, false)]

    expect(
      restarted(
        (ms) => (ms < 100 ? [1, 2] : ms < 1700 ? [1] : [1, 2]),
        released,
        () => [],
        answer,
      ),
    ).toEqual([{ answerSentAt: t0 + 1500, heldInSet: 0, missing: 1, matchedAfterMs: 200, committedInLostWindow: 1 }])
  })

  it('calls the set recovered at a sample whose only gap is a slot released after the answer and a moment before it, once the next sample shows that slot back', () => {
    const released = [change(2, 0.1, true), change(2, 1.55, false)]
    const heldUntilReleased = (ms: number) => (ms < 100 ? [1, 2] : [1])

    expect(restarted((ms) => (ms < 1700 ? heldUntilReleased(ms) : [1, 2]), released)).toMatchObject([{ missing: 0, matchedAfterMs: 100 }])
    expect(restarted(heldUntilReleased, released)).toMatchObject([{ missing: 0, matchedAfterMs: null }])
  })

  it('counts a slot claimed by a buyer as in its place, and only the holds committed before the outage in its lost window', () => {
    const claimed = restarted(
      (ms) => (ms === 1600 ? [1] : [1, 2]),
      [],
      (ms) => (ms === 1600 ? [[2, t0 + 1590]] : []),
    )
    const committedAround = restarted((ms) => (ms < 200 ? [1, 2] : ms < 1300 ? [2] : []), [change(1, 0.2, true), change(2, 1.2, true)])

    expect(claimed).toMatchObject([{ missing: 0, matchedAfterMs: 100 }])
    expect(committedAround).toMatchObject([{ committedInLostWindow: 1 }])
  })

  it('counts a slot released a moment before a sample as on its way back at that sample, as the release bound allows, and as wrong at the next one', () => {
    const released = [change(2, 0.1, true), change(2, 1.95, false)]
    const heldUntilReleased = (ms: number) => (ms < 100 ? [1, 2] : ms <= 1000 ? [1] : [])
    const backAtOnce = (ms: number) => (ms < 2000 ? heldUntilReleased(ms) : ms === 2000 ? [1] : [1, 2])
    const backAfterTwoSamples = (ms: number) => (ms < 2100 ? heldUntilReleased(ms) : ms === 2100 ? [1] : [1, 2])

    expect(restarted(backAtOnce, released)).toMatchObject([{ heldInSet: 0, missing: 1, matchedAfterMs: 500 }])
    expect(restarted(backAfterTwoSamples, released)).toMatchObject([{ matchedAfterMs: 700 }])
  })

  it('counts the free slots missing from a wiped set until the load fills it, and none matched when it never does', () => {
    const loaded = restarted((ms) => (ms >= 1600 && ms < 2000 ? [] : [1, 2]), [])
    const neverLoaded = restarted((ms) => (ms >= 1600 ? [] : [1, 2]), [])

    expect(loaded).toEqual([{ answerSentAt: t0 + 1500, heldInSet: 0, missing: 2, matchedAfterMs: 500, committedInLostWindow: 0 }])
    expect(neverLoaded).toMatchObject([{ missing: 2, matchedAfterMs: null }])
  })
})
