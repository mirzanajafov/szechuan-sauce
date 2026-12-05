import { capacityWindow, type RequestRecord, summarize } from '@szechuan/loadgen'
import { describe, expect, it } from 'vitest'
import { capacityMetrics, dropMetrics, invalidity, phasesAround } from '../src/metrics.ts'
import { aConfirmation, aHold, aPayment, aPoll, aRecord, aVisit, joinedAt, notStarted, queued, soldOut } from './builders.ts'

describe('a drop run', () => {
  it('counts a buyer with a hold as a winner, one told sold out as a loser even before it was final, and one who never heard either as neither', () => {
    const records = [
      aRecord({ buyer: 1 }),
      soldOut(2, false),
      soldOut(2, true, { scheduledAt: 3000, sentAt: 3000, leftQueueAt: 3000, endedAt: 3010 }),
      soldOut(3, false),
      aRecord({ buyer: 4, status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 } }),
      aRecord({ buyer: 4, delivery: 'timed_out', status: null, answer: null, scheduledAt: 2000, sentAt: 2000, leftQueueAt: 2000, endedAt: 12_000 }),
    ]

    expect(dropMetrics(records, 0, 500, 60_000)).toMatchObject({ humans: 4, winners: 1, losers: 2, gaveUp: 1, timeToSellOutMs: 500, timeToEndMs: 60_000 })
  })

  it('counts a buyer whose only no came after they stopped waiting for it as a loser', () => {
    const records = [
      aRecord({ buyer: 1 }),
      aRecord({
        buyer: 2,
        delivery: 'timed_out',
        status: null,
        answer: null,
        endedAt: 10_000,
        late: { status: 409, answer: { outcome: 'sold_out', final: true } },
      }),
    ]

    expect(dropMetrics(records, 0, 0, 20_000)).toMatchObject({ winners: 1, losers: 1, gaveUp: 0 })
  })

  it('counts a buyer whose hold was granted after they stopped waiting for it as a winner', () => {
    const records = [
      aRecord({ buyer: 1, delivery: 'timed_out', status: null, answer: null, endedAt: 10_000, late: { status: 201, answer: aHold(1) } }),
      soldOut(2, true),
    ]

    expect(dropMetrics(records, 0, 0, 20_000)).toMatchObject({ winners: 1, losers: 1, gaveUp: 0 })
  })

  it('counts a winner as bought once a payment for their hold was confirmed, also when the confirmation came after they stopped waiting', () => {
    const records = [
      aRecord({ buyer: 1 }),
      aPayment(1, 'confirmed'),
      aPayment(1, 'confirmed'),
      aRecord({ buyer: 2 }),
      aPayment(2, 'payment_failed'),
      aRecord({ buyer: 3 }),
      aPayment(3, 'confirmed', { delivery: 'timed_out', status: null, answer: null, late: { status: 200, answer: aConfirmation(3) } }),
      aRecord({ buyer: 4 }),
      aRecord({ buyer: 5 }),
      aPayment(5, 'too_late'),
    ]

    expect(dropMetrics(records, 0, 0, 1000)).toMatchObject({ winners: 5, bought: 2 })
  })

  it('counts a buyer turned away with busy answers until they gave up as losing to a later winner by arrival, and has no first-request fairness without them', () => {
    const busy = { status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 } }
    const records = [aRecord({ buyer: 1, scheduledAt: 0, sentAt: 0, ...busy }), aRecord({ buyer: 2, scheduledAt: 100, sentAt: 100 })]

    expect(dropMetrics(records, 0, 0, 1000)).toMatchObject({
      gaveUp: 1,
      fairness: { arrival: { earlierLoserShare: 1, pairInversionRate: 1 }, firstRequest: { earlierLoserShare: null, pairInversionRate: null } },
    })
  })

  it('compares only the pairs at different times, so a buyer who gave up before the start loses every pair to winners after it while the share counts half the winners', () => {
    const busy = { status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 } }
    const records = [
      aRecord({ buyer: 1, scheduledAt: -100, sentAt: -100, ...busy }),
      aRecord({ buyer: 2, scheduledAt: -50, sentAt: -50 }),
      aRecord({ buyer: 3, scheduledAt: 100, sentAt: 100 }),
    ]

    expect(dropMetrics(records, 0, 0, 1000).fairness.arrival).toEqual({ earlierLoserShare: 0.5, pairInversionRate: 1 })
  })

  it('ties everyone who arrived before the start at the start, which leaves neither measure anything to compare', () => {
    const records = [aRecord({ buyer: 1, scheduledAt: -300, sentAt: -300 }), soldOut(2, true, { scheduledAt: -100, sentAt: -100 })]

    expect(dropMetrics(records, 0, 0, 1000).fairness.arrival).toEqual({ earlierLoserShare: null, pairInversionRate: null })
  })

  it('orders buyers by when the system first heard from them after the start, apart from when they arrived', () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 100, sentAt: 100, leftQueueAt: 900 }),
      soldOut(2, true, { scheduledAt: 200, sentAt: 200, leftQueueAt: 300 }),
    ]

    expect(dropMetrics(records, 0, 0, 1000).fairness).toEqual({
      arrival: { earlierLoserShare: 0, pairInversionRate: 0 },
      firstRequest: { earlierLoserShare: 1, pairInversionRate: 1 },
    })
  })

  it('times the purchases answered held and those told sold out or ended apart from the scheduled send, and the wait in the proxy queue on its own', () => {
    const records = [aRecord({ buyer: 1, scheduledAt: 0, leftQueueAt: 40, endedAt: 50 }), soldOut(2, true, { scheduledAt: 0, leftQueueAt: 5, endedAt: 7 })]

    expect(dropMetrics(records, 0, 0, 1000).purchase).toEqual({
      all: { count: 2, p50: 7, p99: 50, p999: 50, max: 50 },
      held: { count: 1, p50: 50, p99: 50, p999: 50, max: 50 },
      toldNo: { count: 1, p50: 7, p99: 7, p999: 7, max: 7 },
      decision: { count: 2, p50: 7, p99: 50, p999: 50, max: 50 },
      queue: { count: 2, p50: 5, p99: 40, p999: 40, max: 40 },
    })
  })

  it('keeps a replayed hold out of the held group, and puts an ended answer with the sold out ones', () => {
    const records = [
      aRecord({ buyer: 1 }),
      aRecord({ buyer: 1, answer: { ...aHold(1), outcome: 'replay' } }),
      soldOut(2, true),
      aRecord({ buyer: 3, status: 409, answer: { outcome: 'ended' } }),
    ]

    expect(dropMetrics(records, 0, 0, 1000).purchase).toMatchObject({ all: { count: 4 }, held: { count: 1 }, toldNo: { count: 2 } })
  })

  it('counts a purchase dropped in the proxy queue as waiting there until its buyer gave up', () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 0, sentAt: 0, leftQueueAt: 3, endedAt: 9 }),
      soldOut(2, true, { scheduledAt: 0, sentAt: 0, leftQueueAt: null, endedAt: 10_000, delivery: 'dropped', status: null, answer: null }),
    ]

    expect(dropMetrics(records, 0, 0, 20_000).purchase.queue).toMatchObject({ count: 2, max: 10_000 })
  })

  it('hears a purchase sent just before the start and answered after it at the start', () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: -10, sentAt: -10, leftQueueAt: -5 }),
      soldOut(2, true, { scheduledAt: 50, sentAt: 50, leftQueueAt: 50 }),
      aRecord({ buyer: 3, scheduledAt: 100, sentAt: 100, leftQueueAt: 100 }),
    ]

    expect(dropMetrics(records, 0, 0, 1000).fairness.firstRequest).toEqual({ earlierLoserShare: 0.5, pairInversionRate: 0.5 })
  })

  it('does not take an answer of not started as the system hearing from its buyer', () => {
    const records = [
      notStarted(1, { scheduledAt: 10, sentAt: 10, leftQueueAt: 10 }),
      soldOut(1, true, { scheduledAt: 300, sentAt: 300, leftQueueAt: 300 }),
      aRecord({ buyer: 2, scheduledAt: 200, sentAt: 200, leftQueueAt: 200 }),
    ]

    expect(dropMetrics(records, 0, 0, 1000).fairness.firstRequest).toEqual({ earlierLoserShare: 0, pairInversionRate: 0 })
  })

  it('does not count a purchase answered busy as the system hearing from its buyer', () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 100, sentAt: 100, leftQueueAt: 900 }),
      aRecord({ buyer: 2, scheduledAt: 200, sentAt: 200, leftQueueAt: 210, status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 } }),
      soldOut(2, true, { scheduledAt: 1000, sentAt: 1000, leftQueueAt: 1000 }),
    ]

    expect(dropMetrics(records, 0, 0, 2000).fairness.firstRequest).toEqual({ earlierLoserShare: 0, pairInversionRate: 0 })
  })

  it('does not count a purchase that timed out unanswered as the system hearing from its buyer', () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 100, sentAt: 100, leftQueueAt: 900 }),
      soldOut(2, true, { scheduledAt: 200, sentAt: 200, leftQueueAt: 210, delivery: 'timed_out', status: null, answer: null }),
      soldOut(2, true, { scheduledAt: 1000, sentAt: 1000, leftQueueAt: 1000 }),
    ]

    expect(dropMetrics(records, 0, 0, 2000).fairness.firstRequest).toEqual({ earlierLoserShare: 0, pairInversionRate: 0 })
  })

  it('does not take a late answer of not started as the system hearing from its buyer', () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 100, sentAt: 100, leftQueueAt: 900 }),
      aRecord({
        buyer: 2,
        scheduledAt: -20,
        sentAt: -20,
        leftQueueAt: -10,
        delivery: 'timed_out',
        status: null,
        answer: null,
        late: { status: 409, answer: notStarted(2).answer },
      }),
      soldOut(2, true, { scheduledAt: 1000, sentAt: 1000, leftQueueAt: 1000 }),
    ]

    expect(dropMetrics(records, 0, 0, 2000).fairness.firstRequest).toEqual({ earlierLoserShare: 0, pairInversionRate: 0 })
  })

  it('does not count a purchase that no instance accepted as the system hearing from its buyer', () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 100, sentAt: 100, leftQueueAt: 900 }),
      soldOut(2, true, { scheduledAt: 200, sentAt: 200, leftQueueAt: 210, delivery: 'failed', status: null, answer: null }),
      soldOut(2, true, { scheduledAt: 1000, sentAt: 1000, leftQueueAt: 1000 }),
    ]

    expect(dropMetrics(records, 0, 0, 2000).fairness.firstRequest).toEqual({ earlierLoserShare: 0, pairInversionRate: 0 })
  })

  it('counts a queued buyer whose poll told it a hold as a winner, and one told sold out by a poll at the end as a loser, not as giving up', () => {
    const records = [
      queued(1),
      aPoll(1, 200, aHold(1), { scheduledAt: 500, sentAt: 500, leftQueueAt: 500, endedAt: 600 }),
      queued(2),
      aPoll(2, 202, queued(2).answer, { scheduledAt: 500, sentAt: 500, leftQueueAt: 500, endedAt: 5500 }),
      aPoll(2, 200, soldOut(2, true).answer, { scheduledAt: 5500, sentAt: 5500, leftQueueAt: 5500, endedAt: 5600 }),
    ]

    expect(dropMetrics(records, 0, 0, 6000)).toMatchObject({ humans: 2, winners: 1, losers: 1, gaveUp: 0 })
  })

  it('orders a queued buyer by when its request was taken into the queue, not by when a poll told it the decision', () => {
    const records = [
      queued(1, { scheduledAt: 100, sentAt: 100, leftQueueAt: 100 }),
      aPoll(1, 200, aHold(1), { scheduledAt: 2000, sentAt: 2000, leftQueueAt: 3000, endedAt: 3010 }),
      queued(2, { scheduledAt: 200, sentAt: 200, leftQueueAt: 200 }),
      aPoll(2, 200, soldOut(2, true).answer, { scheduledAt: 900, sentAt: 900, leftQueueAt: 1000, endedAt: 1010 }),
    ]

    expect(dropMetrics(records, 0, 0, 5000).fairness.firstRequest).toEqual({ earlierLoserShare: 0, pairInversionRate: 0 })
  })

  it("times a decision from the first purchase's scheduled send to the answer that carried it, on the purchase or on a poll of its request", () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 0, sentAt: 0, endedAt: 50 }),
      queued(2, { scheduledAt: 0, sentAt: 0, endedAt: 2000 }),
      aPoll(2, 200, soldOut(2, true).answer, { scheduledAt: 2000, sentAt: 2000, leftQueueAt: 2000, endedAt: 2600 }),
    ]

    expect(dropMetrics(records, 0, 0, 5000).purchase.decision).toEqual({ count: 2, p50: 50, p99: 2600, p999: 2600, max: 2600 })
  })

  it("times one decision per buyer, from its first purchase's scheduled send to its first hold or else its final no, retries and backoff included", () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 0, sentAt: 0, endedAt: 50 }),
      soldOut(2, false, { scheduledAt: 0, sentAt: 0, endedAt: 7 }),
      soldOut(2, true, { scheduledAt: 3000, sentAt: 3000, endedAt: 3009 }),
      aRecord({ buyer: 3, status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 }, endedAt: 4 }),
      soldOut(4, false, { scheduledAt: 0, sentAt: 0, endedAt: 5 }),
      aRecord({ buyer: 4, scheduledAt: 4000, sentAt: 4000, endedAt: 4030 }),
      soldOut(5, false, { scheduledAt: 0, sentAt: 0, endedAt: 6 }),
    ]

    const { purchase } = dropMetrics(records, 0, 0, 5000)

    expect(purchase.decision).toEqual(summarize([50, 3009, 4030]))
  })

  it("times a buyer whose purchase's answer came after it stopped waiting from that first purchase, not from the retry that replayed its hold", () => {
    const records = [
      aRecord({
        buyer: 1,
        scheduledAt: 0,
        sentAt: 0,
        endedAt: 10_000,
        delivery: 'timed_out',
        status: null,
        answer: null,
        late: { status: 201, answer: aHold(1) },
      }),
      aRecord({ buyer: 1, scheduledAt: 11_000, sentAt: 11_000, endedAt: 11_050, answer: { ...aHold(1), outcome: 'replay' } }),
    ]

    expect(dropMetrics(records, 0, 0, 20_000).purchase.decision).toEqual(summarize([11_050]))
  })

  it('counts the polls apart from the other requests, so long polls dilute no share, while a refused poll still makes the run invalid', () => {
    const refusedPoll = aPoll(1, 404, { error: 'not found' })
    const records = [queued(1), aPoll(1, 202, queued(1).answer), refusedPoll]

    const metrics = dropMetrics(records, 0, 0, 5000)

    expect([metrics.requests.count, metrics.polls.count, metrics.polls.rejected]).toEqual([1, 2, 1])
    expect(invalidity(metrics, { faultRun: false })).toEqual([expect.stringContaining('refused 1 requests')])
  })

  it('counts busy answers apart from errors, and timeouts and cut connections as errors', () => {
    const records = [
      aRecord({ buyer: 1 }),
      aRecord({ buyer: 2, status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 } }),
      aRecord({ buyer: 3, delivery: 'failed', status: null, answer: null }),
      aRecord({ buyer: 4, delivery: 'timed_out', status: null, answer: null }),
    ]

    expect(dropMetrics(records, 0, 0, 1000).requests).toMatchObject({ count: 4, errorShare: 0.5, busyShare: 0.25 })
  })
})

describe('a drop run with the room', () => {
  const issued = { challenge: 'a challenge', difficulty: 4, expiresAt: '2026-11-17T12:05:00.000Z' }
  const admitted = { outcome: 'admitted', admission: 'an admission', expiresAt: '2026-11-17T12:01:00.000Z' }
  const waiting = { outcome: 'waiting', ahead: 5, retryAfterMs: 1000 }
  const at = (scheduledAt: number, endedAt = scheduledAt + 10) => ({ scheduledAt, sentAt: scheduledAt, leftQueueAt: scheduledAt, endedAt })

  it('counts every visitor among the humans, the ones never admitted too, and times admission from the challenge sent at arrival', () => {
    const records = [
      aVisit(1, 'challenge', 201, issued, at(100)),
      joinedAt(1, 1.5, at(1100)),
      aVisit(1, 'status', 200, waiting, at(1200)),
      aVisit(1, 'status', 200, admitted, at(2200, 2300)),
      aRecord({ buyer: 1, ...at(2500) }),
      aVisit(2, 'challenge', 201, issued, at(150)),
      joinedAt(2, 1.2, at(1150)),
      aVisit(2, 'status', 200, { outcome: 'sold_out', final: true }, at(1250)),
      aVisit(3, 'challenge', 201, issued, at(200)),
      joinedAt(3, 1.9, at(1200)),
      aVisit(3, 'status', 200, { outcome: 'lapsed' }, at(1300)),
    ]

    expect(dropMetrics(records, 0, 3000, 60_000)).toMatchObject({
      humans: 3,
      winners: 1,
      losers: 1,
      gaveUp: 1,
      room: { humans: 3, joined: 3, admitted: 1, lapsed: 1, arrivalToAdmission: summarize([2200]), pollsPerHuman: 4 / 3 },
    })
  })

  it('times admission from the start for a human who arrived before it, since nobody is admitted earlier', () => {
    const records = [
      aVisit(1, 'challenge', 201, issued, at(-40_000)),
      joinedAt(1, 0.3, at(-39_000)),
      aVisit(1, 'status', 200, waiting, at(-38_000)),
      aVisit(1, 'status', 200, admitted, at(900, 1000)),
      aRecord({ buyer: 1, ...at(1200) }),
    ]

    expect(dropMetrics(records, 0, 3000, 60_000).room?.arrivalToAdmission).toEqual(summarize([1000]))
  })

  it("measures fairness against the line's order by the key in each ticket, apart from fairness against arrival", () => {
    const records = [
      aVisit(1, 'challenge', 201, issued, at(100)),
      joinedAt(1, 1.7, at(1100)),
      aVisit(1, 'status', 200, { outcome: 'sold_out', final: true }, at(1200)),
      aVisit(2, 'challenge', 201, issued, at(200)),
      joinedAt(2, 1.3, at(1200)),
      aVisit(2, 'status', 200, admitted, at(1300)),
      aRecord({ buyer: 2, ...at(1500) }),
    ]

    expect(dropMetrics(records, 0, 2000, 60_000)).toMatchObject({
      fairness: { arrival: { earlierLoserShare: 1, pairInversionRate: 1 } },
      room: { lineFairness: { earlierLoserShare: 0, pairInversionRate: 0 } },
    })
  })

  it('measures fairness against when each human joined, before the start too, where the arrival reading ties everyone at the start', () => {
    const records = [
      aVisit(1, 'challenge', 201, issued, at(-31_000)),
      joinedAt(1, 0.7, at(-30_000)),
      aVisit(1, 'status', 200, { outcome: 'sold_out', final: true }, at(1200)),
      aVisit(2, 'challenge', 201, issued, at(-21_000)),
      joinedAt(2, 0.2, at(-20_000)),
      aVisit(2, 'status', 200, admitted, at(1300)),
      aRecord({ buyer: 2, ...at(1500) }),
    ]
    const metrics = dropMetrics(records, 0, 2000, 60_000)

    expect(metrics.fairness.arrival).toEqual({ earlierLoserShare: null, pairInversionRate: null })
    expect(metrics.room).toMatchObject({
      joinFairness: { earlierLoserShare: 1, pairInversionRate: 1 },
      lineFairness: { earlierLoserShare: 0, pairInversionRate: 0 },
    })
  })

  it("counts the room's requests and its 429s apart from the purchases, holds them to the schedule lag, and makes a run whose room refused one invalid", () => {
    const records = [
      aVisit(1, 'challenge', 201, issued, at(100)),
      joinedAt(1, 1.5, { scheduledAt: 1100, sentAt: 1130, leftQueueAt: 1130, endedAt: 1140 }),
      aVisit(1, 'status', 429, { outcome: 'too_early', retryAfterMs: 400 }, at(1200)),
      aVisit(1, 'status', 400, { message: 'a status needs the ticket in the Ticket header' }, at(1300)),
      aRecord({ buyer: 1, ...at(1500) }),
    ]

    const metrics = dropMetrics(records, 0, 2000, 60_000)

    expect(metrics.requests.count).toBe(1)
    expect(metrics.room).toMatchObject({ requests: { count: 4, rejected: 1 }, tooEarly: 1 })
    expect(metrics.scheduleLagP99Ms).toBe(30)
    expect(invalidity(metrics, { faultRun: false })).toContain(
      "the room refused 1 of the humans' requests, a bad solution or ticket among them, so the harness sent something wrong",
    )
  })

  it("leaves the room's key out of a drop without the room, so its summary keeps the shape of the committed ones", () => {
    expect('room' in dropMetrics([aRecord({ buyer: 1 })], 0, 0, 1000)).toBe(false)
  })

  it("makes a run invalid when the room refused a human's join or ticket, since only the harness can send a human's one wrong", () => {
    const records = [
      aVisit(1, 'challenge', 201, issued, at(100)),
      aVisit(1, 'join', 403, { outcome: 'refused', reason: 'not solved' }, at(1100)),
      aRecord({ buyer: 2, ...at(200) }),
    ]

    expect(invalidity(dropMetrics(records, 0, 2000, 60_000), { faultRun: false })).toEqual([
      "the room refused 1 of the humans' requests, a bad solution or ticket among them, so the harness sent something wrong",
    ])
  })
})

describe('a capacity cell', () => {
  const stream = (perSecond: number, latencyMs: (scheduledAt: number) => number) =>
    Array.from({ length: (perSecond * (capacityWindow.warmUpMs + capacityWindow.measuredMs)) / 1000 }, (_, index) => {
      const scheduledAt = (index * 1000) / perSecond
      return aRecord({ buyer: index, scheduledAt, sentAt: scheduledAt, leftQueueAt: scheduledAt, endedAt: scheduledAt + latencyMs(scheduledAt) })
    })

  it('counts only the purchases scheduled in the measured window, and sustains a step when all of them hold quickly', () => {
    const [first, ...rest] = stream(100, () => 20)
    const busyInWarmUp = aRecord({ ...first, status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 } })

    expect(capacityMetrics([busyInWarmUp, ...rest], 0, 100)).toMatchObject({
      offered: 100,
      achieved: 100,
      sustained: true,
      notHeld: { busy: 0, failed: 0, otherAnswers: 0 },
    })
  })

  it('takes the achieved rate from the holds that completed in the window, so a growing backlog cannot pass as throughput', () => {
    const backlogged = capacityMetrics(
      stream(100, (scheduledAt) => scheduledAt / 2),
      0,
      100,
    )

    expect(backlogged.achieved).toBeLessThan(70)
    expect(backlogged.sustained).toBe(false)
  })

  it('does not sustain a step whose p99 reaches 100 ms', () => {
    expect(
      capacityMetrics(
        stream(100, () => 100),
        0,
        100,
      ).sustained,
    ).toBe(false)
  })

  it('does not sustain a step with a single purchase in the window answered busy', () => {
    const records = stream(100, () => 20)
    const busy = records.map((record) => (record.buyer === 500 ? aRecord({ ...record, status: 503, answer: { outcome: 'busy', retryAfterMs: 1000 } }) : record))

    expect(capacityMetrics(busy, 0, 100)).toMatchObject({ sustained: false, notHeld: { busy: 1, failed: 0, otherAnswers: 0 } })
  })
})

describe('a run that cannot be used', () => {
  it('is one whose schedule lag reached 20 ms at p99, or 50 ms in a fault run', () => {
    const late = (lagMs: number) =>
      dropMetrics(
        Array.from({ length: 100 }, (_, buyer) => aRecord({ buyer, scheduledAt: 0, sentAt: buyer < 98 ? 1 : lagMs })),
        0,
        0,
        1000,
      )

    expect(invalidity(late(19.9), { faultRun: false })).toEqual([])
    expect(invalidity(late(20), { faultRun: false })).toEqual(["the generator's schedule lag was 20.0 ms at p99, at or over the 20 ms limit"])
    expect(invalidity(late(49.9), { faultRun: true })).toEqual([])
    expect(invalidity(late(50), { faultRun: true })).toEqual(["the generator's schedule lag was 50.0 ms at p99, at or over the 50 ms limit for a fault run"])
  })

  it('is one where the API refused requests as malformed, unauthorized or not found, because then the harness sent them wrong', () => {
    const records = [aRecord({ buyer: 1 }), aRecord({ buyer: 2, status: 401, answer: { message: 'Unauthorized' } })]

    expect(invalidity(dropMetrics(records, 0, 0, 1000), { faultRun: false })).toEqual([
      'the API refused 1 requests as malformed, unauthorized or not found, so the harness sent something wrong',
    ])
  })
})

describe('the phases around a fault', () => {
  const window = { startedAt: 1000, endedAt: 2000 }
  const purchase = (buyer: number, scheduledAt: number, endedAt: number, status = 201) =>
    aRecord({ buyer, scheduledAt, sentAt: scheduledAt, leftQueueAt: scheduledAt, endedAt, status })

  it('put a purchase in the phase its whole span overlaps: before when answered before the window, during when it overlaps it, after when sent from its end', () => {
    const records = [
      purchase(1, 100, 110),
      purchase(2, 900, 1400),
      purchase(3, 1500, 2100, 503),
      purchase(4, 2000, 2020),
      aPayment(1, 'confirmed', { scheduledAt: 1500, endedAt: 1600 }),
    ]

    const { all, before, during, after } = phasesAround(records, window)

    expect([all?.requests.count, before?.requests.count, during?.requests.count, after?.requests.count]).toEqual([4, 1, 2, 1])
    expect(before?.latency).toEqual(summarize([10]))
    expect(during?.latency).toEqual(summarize([500, 600]))
    expect(during?.requests.busyShare).toBe(0.5)
    expect(after?.latency).toEqual(summarize([20]))
  })

  it("follow a queued purchase through its buyer's polls to the final answer, and place it by that whole span", () => {
    const records = [
      queued(1, { scheduledAt: 500, sentAt: 500, leftQueueAt: 500, endedAt: 510 }),
      aPoll(1, 202, queued(1).answer, { scheduledAt: 700, sentAt: 700, endedAt: 710 }),
      aPoll(1, 200, aHold(1), { scheduledAt: 1500, sentAt: 1500, endedAt: 1600 }),
      aPoll(1, 200, aHold(1), { scheduledAt: 1800, sentAt: 1800, endedAt: 1810 }),
      queued(2, { scheduledAt: 2500, sentAt: 2500, leftQueueAt: 2500, endedAt: 2510 }),
      aPoll(2, 503, { error: 'busy' }, { scheduledAt: 2700, sentAt: 2700, endedAt: 2800 }),
    ]

    const { before, during, after } = phasesAround(records, window)

    expect(before).toBeNull()
    expect(during?.latency).toEqual(summarize([1100]))
    expect(during?.requests.busyShare).toBe(0)
    expect(after).toMatchObject({ requests: { count: 1, busyShare: 1 }, undecidedShare: 0, latency: summarize([300]) })
  })

  it("matches each poll to its own queued request, so a buyer's second queued purchase never borrows the first one's hold", () => {
    const records = [
      queued(1, { scheduledAt: 500, sentAt: 500, leftQueueAt: 500, endedAt: 510, answer: { outcome: 'queued', requestId: 'first' } }),
      queued(1, { scheduledAt: 520, sentAt: 520, leftQueueAt: 520, endedAt: 530, answer: { outcome: 'queued', requestId: 'second' } }),
      aPoll(1, 200, aHold(1), { requestId: 'first', scheduledAt: 700, sentAt: 700, endedAt: 760 }),
      aPoll(1, 503, { error: 'busy' }, { requestId: 'second', scheduledAt: 800, sentAt: 800, endedAt: 900 }),
    ]

    expect(phasesAround(records, { startedAt: 5000, endedAt: 6000 }).before).toEqual({
      requests: { count: 2, errorShare: 0, busyShare: 0.5, rejected: 0 },
      undecidedShare: 0,
      latency: summarize([260, 380]),
    })
  })

  it('counts a queued purchase whose polls ended still queued as undecided, not as a quick success, and one whose last poll failed or was busy by that answer, as a direct purchase would count', () => {
    const records = [
      queued(1, { scheduledAt: 500, sentAt: 500, leftQueueAt: 500, endedAt: 510 }),
      aPoll(1, 202, queued(1).answer, { scheduledAt: 700, sentAt: 700, endedAt: 1200 }),
      aPoll(1, 202, queued(1).answer, { scheduledAt: 1300, sentAt: 1300, endedAt: 2500 }),
      queued(2, { scheduledAt: 600, sentAt: 600, leftQueueAt: 600, endedAt: 610 }),
      queued(3, { scheduledAt: 2100, sentAt: 2100, leftQueueAt: 2100, endedAt: 2110 }),
      aPoll(3, 202, queued(3).answer, { scheduledAt: 2200, sentAt: 2200, endedAt: 2300 }),
      aPoll(3, 0, null, { scheduledAt: 2400, sentAt: 2400, endedAt: 2900, delivery: 'timed_out', status: null }),
    ]

    const { before, during } = phasesAround(records, window)

    expect(before).toMatchObject({ requests: { count: 1 }, undecidedShare: 1 })
    expect(during).toMatchObject({ requests: { count: 1, errorShare: 0, busyShare: 0 }, undecidedShare: 1, latency: { count: 0 } })
    expect(phasesAround(records, window).after).toMatchObject({ requests: { count: 1, errorShare: 1 }, undecidedShare: 0, latency: summarize([800]) })
  })

  it("file each purchase's schedule lag by when it was sent, not when it was due, apart from the span that places its other figures, and never by a poll's send, to show where a fault run's lag sat", () => {
    const sent = (buyer: number, scheduledAt: number, lagMs: number, endedAt: number) =>
      aRecord({ buyer, scheduledAt, sentAt: scheduledAt + lagMs, leftQueueAt: scheduledAt + lagMs, endedAt })
    const records = [
      sent(1, 100, 3, 200),
      sent(2, 900, 40, 1500),
      sent(3, 1100, 5, 1500),
      sent(4, 980, 60, 1100),
      sent(5, 1990, 30, 2100),
      sent(6, 2100, 7, 2200),
      queued(7, { scheduledAt: 2300, sentAt: 2302, leftQueueAt: 2302, endedAt: 2310 }),
      aPoll(7, 200, aHold(7), { scheduledAt: 2500, sentAt: 2590, endedAt: 2600 }),
    ]

    const phases = phasesAround(records, window)

    expect(phases.scheduleLagP99Ms).toEqual({ before: 40, during: 60, after: 30 })
    expect([phases.before?.requests.count, phases.during?.requests.count]).toEqual([1, 4])
    expect(phasesAround([sent(2, 900, 40, 1500)], window)).toMatchObject({ before: null, scheduleLagP99Ms: { before: 40, during: null } })
  })

  it("file a room request's schedule lag in the phase it was sent in, since a room run's burst is its challenges and polls", () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 100, sentAt: 103, leftQueueAt: 103, endedAt: 200 }),
      aVisit(
        2,
        'challenge',
        201,
        { challenge: 'a challenge', difficulty: 1, expiresAt: '2026-11-17T12:05:00.000Z' },
        { scheduledAt: 300, sentAt: 345, endedAt: 350 },
      ),
      aVisit(2, 'status', 200, { outcome: 'waiting', ahead: 3, retryAfterMs: 1000 }, { scheduledAt: 1200, sentAt: 1270, endedAt: 1280 }),
    ]

    expect(phasesAround(records, window).scheduleLagP99Ms).toEqual({ before: 45, during: 70, after: null })
  })

  it('give a phase with no purchase no figures rather than zeros that would read as a perfect phase', () => {
    expect(phasesAround([purchase(1, 2500, 2510)], window)).toMatchObject({ before: null, during: null })
    expect(phasesAround([], window)).toEqual({
      all: null,
      before: null,
      during: null,
      after: null,
      scheduleLagP99Ms: { before: null, during: null, after: null },
    })
  })

  it("times a decision by the loadgen's own stopping rule: a poll's sold out ends the wait, and a purchase's sold out only once it is final or the buyer gave up", () => {
    const records = [
      queued(1, { scheduledAt: 0, sentAt: 0, endedAt: 10 }),
      aPoll(1, 200, soldOut(1, false).answer, { scheduledAt: 100, sentAt: 100, endedAt: 140 }),
      soldOut(2, false, { scheduledAt: 0, sentAt: 0, endedAt: 20 }),
      soldOut(2, false, { scheduledAt: 61_000, sentAt: 61_000, endedAt: 61_030 }),
      soldOut(3, false, { scheduledAt: 0, sentAt: 0, endedAt: 25 }),
      soldOut(3, true, { scheduledAt: 3000, sentAt: 3000, endedAt: 3015 }),
      soldOut(4, false, { scheduledAt: 0, sentAt: 0, endedAt: 30 }),
      queued(5, { scheduledAt: 0, sentAt: 0, endedAt: 10 }),
      aPoll(5, 503, { error: 'busy' }, { scheduledAt: 100, sentAt: 100, endedAt: 120 }),
    ]

    expect(dropMetrics(records, 0, 0, 70_000).purchase.decision).toEqual(summarize([140, 3015, 61_030]))
  })
})

describe('a drop with bots in it', () => {
  const asBot = (actor: 'hammer' | 'swarm', record: RequestRecord): RequestRecord => ({ ...record, actor })
  const hammer = 200_000
  const swarm = 200_001
  const issued = { challenge: 'a challenge', difficulty: 4, expiresAt: '2026-11-17T12:05:00.000Z' }
  const at = (scheduledAt: number, endedAt = scheduledAt + 10) => ({ scheduledAt, sentAt: scheduledAt, leftQueueAt: scheduledAt, endedAt })

  it("counts buyers, winners, latency and fairness over humans only, and reports the bots' share of holds and orders by persona", () => {
    const records = [
      aRecord({ buyer: 1, ...at(100) }),
      aPayment(1, 'confirmed'),
      soldOut(2, true, at(150)),
      asBot('hammer', aRecord({ buyer: hammer, ...at(50) })),
      asBot('hammer', aPayment(hammer, 'confirmed')),
      asBot('swarm', aRecord({ buyer: swarm, ...at(60) })),
    ]

    const metrics = dropMetrics(records, 0, 2000, 60_000)

    expect(metrics).toMatchObject({ humans: 2, winners: 1, bought: 1, losers: 1 })
    expect(metrics.purchase.all.count).toBe(2)
    expect(metrics.bots).toEqual({
      holds: 2 / 3,
      orders: 1 / 2,
      byPersona: {
        hammer: { holds: 1 / 3, orders: 1 / 2, accounts: 1, pressed: 1, firstPressNotStarted: 0, rateLimited: {} },
        swarm: { holds: 1 / 3, orders: 0, accounts: 1, pressed: 1, firstPressNotStarted: 0, rateLimited: {} },
      },
    })
  })

  it('counts the accounts each persona acted with, how many pressed and were told not_started first, and what the limits refused it, by request', () => {
    const limited = { status: 429, answer: { outcome: 'rate_limited', retryAfterMs: 1000 } }
    const signedUp = { status: 201, answer: { accountId: 'a', token: 't' } }
    const signUp = (buyer: number, answered: Partial<RequestRecord>) => asBot('swarm', aRecord({ buyer, type: 'signup', key: null, ...answered, ...at(10) }))
    const records = [
      aRecord({ buyer: 1, ...at(100) }),
      signUp(swarm, signedUp),
      signUp(swarm + 1, signedUp),
      signUp(swarm + 2, limited),
      asBot('swarm', aRecord({ buyer: swarm, ...at(60) })),
      asBot('swarm', soldOut(swarm + 1, true, at(70))),
      asBot('hammer', aRecord({ buyer: hammer, status: 409, answer: { outcome: 'not_started', startsAt: new Date(0).toISOString() }, ...at(-20) })),
      asBot('hammer', aRecord({ buyer: hammer, ...limited, ...at(-10) })),
      asBot('hammer', aRecord({ buyer: hammer, ...limited, ...at(0) })),
      asBot('hammer', soldOut(hammer, true, at(10))),
    ]

    expect(dropMetrics(records, 0, 2000, 60_000).bots?.byPersona).toEqual({
      hammer: { holds: 0, orders: 0, accounts: 1, pressed: 1, firstPressNotStarted: 1, rateLimited: { purchase: 2 } },
      swarm: { holds: 1 / 2, orders: 0, accounts: 2, pressed: 2, firstPressNotStarted: 0, rateLimited: { signup: 1 } },
    })
  })

  it("leaves the bots' key out when no bot sent anything, so every committed series keeps its shape", () => {
    expect('bots' in dropMetrics([aRecord({ buyer: 1 })], 0, 0, 1000)).toBe(false)
  })

  it("doesn't count a bot's refused or malformed requests against the run, since there a refusal is the defense working", () => {
    const records = [
      aRecord({ buyer: 1, ...at(200) }),
      asBot('swarm', aVisit(swarm, 'challenge', 201, issued, at(100))),
      asBot('swarm', aVisit(swarm, 'join', 403, { outcome: 'capped' }, at(1100))),
      asBot('hammer', aRecord({ buyer: hammer, status: 401, answer: { message: 'a forged session' }, ...at(120) })),
    ]

    expect(invalidity(dropMetrics(records, 0, 2000, 60_000), { faultRun: false })).toEqual([])
  })

  it("keeps the generator's lag over every send, bots' included, since the bots' shares rest on the same schedule", () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 100, sentAt: 101, leftQueueAt: 101, endedAt: 120 }),
      asBot('hammer', aRecord({ buyer: hammer, scheduledAt: 100, sentAt: 140, leftQueueAt: 140, endedAt: 160 })),
    ]

    expect(dropMetrics(records, 0, 2000, 60_000).scheduleLagP99Ms).toBe(40)
  })

  it("reports what the defenses cost humans, and doesn't count a human's capped join against the harness", () => {
    const records = [
      aVisit(1, 'challenge', 201, issued, at(100)),
      aVisit(1, 'join', 403, { outcome: 'capped' }, at(1100)),
      aVisit(2, 'challenge', 429, { outcome: 'rate_limited', retryAfterMs: 30_000 }, at(120)),
      aVisit(2, 'challenge', 201, issued, at(30_200)),
      aRecord({ buyer: 3, ...at(200) }),
    ]

    const metrics = dropMetrics(records, 0, 2000, 60_000)

    expect(metrics.turnedAway).toEqual({ capped: 1, rateLimited: 1 })
    expect(invalidity(metrics, { faultRun: false })).toEqual([])
    expect('turnedAway' in dropMetrics([aRecord({ buyer: 1 })], 0, 0, 1000)).toBe(false)
  })

  it("places only humans' purchases in a fault's phases", () => {
    const records = [
      aRecord({ buyer: 1, scheduledAt: 100, sentAt: 100, leftQueueAt: 100, endedAt: 120 }),
      asBot('hammer', aRecord({ buyer: hammer, scheduledAt: 1500, sentAt: 1500, leftQueueAt: 1500, endedAt: 9000 })),
    ]

    expect(phasesAround(records, { startedAt: 1000, endedAt: 2000 }).all?.requests.count).toBe(1)
  })
})
