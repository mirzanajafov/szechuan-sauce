import type { RequestRecord } from '@szechuan/loadgen'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CrowdTally, crowdNumbers, writingWhile } from '../src/live.ts'

const reservation = { id: 'r1', status: 'held', idempotencyKey: 'buyer-1-key-1', expiresAt: '2026-11-19T10:00:25.000Z', confirmedAt: null }
const startsAt = 1000

function aRecord(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    buyer: 0,
    actor: 'human',
    type: 'purchase',
    key: 'buyer-0-key-1',
    scheduledAt: 1000,
    sentAt: 1000,
    leftQueueAt: 1001,
    endedAt: 1100,
    delivery: 'answered',
    status: 201,
    answer: { outcome: 'held', reservation },
    late: null,
    ...overrides,
  }
}

const soldOut = (final: boolean) => ({ status: 409, answer: { outcome: 'sold_out', final } })

describe("the crowd's live numbers", () => {
  it("count a buyer who heard a hold, late or not, time a hold from its press, and give the share of winners an earlier loser didn't get", () => {
    const records = [
      aRecord({ buyer: 0, endedAt: 1200 }),
      aRecord({ buyer: 1, scheduledAt: 1010, ...soldOut(true) }),
      aRecord({ buyer: 2, scheduledAt: 1020, endedAt: 1320 }),
      aRecord({
        buyer: 3,
        scheduledAt: 1030,
        delivery: 'timed_out',
        status: null,
        answer: null,
        late: { status: 201, answer: { outcome: 'held', reservation } },
      }),
    ]

    expect(crowdNumbers(records, startsAt, 4)).toEqual({ buyers: 4, winners: 3, holdP99Ms: 300, earlierLoserShare: 2 / 3 })
  })

  it('time a hold that came on a poll from the press it answers, not from the poll', () => {
    const records = [
      aRecord({ buyer: 0, endedAt: 1050, status: 202, answer: { outcome: 'queued', requestId: '7' } }),
      aRecord({ buyer: 0, type: 'poll', requestId: '7', scheduledAt: 1900, endedAt: 1950 }),
    ]

    expect(crowdNumbers(records, startsAt, 1)).toMatchObject({ winners: 1, holdP99Ms: 950 })
  })

  it('count a replay or an existing hold as a winner, but time only the press that got its hold', () => {
    const records = [
      aRecord({ buyer: 0, endedAt: 1100 }),
      aRecord({ buyer: 0, key: 'buyer-0-key-2', scheduledAt: 1500, endedAt: 4000, answer: { outcome: 'replay', reservation } }),
      aRecord({ buyer: 1, scheduledAt: 1500, endedAt: 9000, answer: { outcome: 'already_reserved', reservation } }),
    ]

    expect(crowdNumbers(records, startsAt, 2)).toMatchObject({ winners: 2, holdP99Ms: 100 })
  })

  it('count everyone who came before the start as arriving at it, so a lottery among them is no earlier arrival lost', () => {
    const records = [
      aRecord({ buyer: 0, type: 'join', scheduledAt: 400, answer: { outcome: 'joined', ticket: 't0' } }),
      aRecord({ buyer: 0, scheduledAt: 2000, endedAt: 2100, ...soldOut(true) }),
      aRecord({ buyer: 1, type: 'join', scheduledAt: 600, answer: { outcome: 'joined', ticket: 't1' } }),
      aRecord({ buyer: 1, scheduledAt: 1500, endedAt: 1600 }),
      aRecord({ buyer: 2, scheduledAt: 1200, endedAt: 1300, ...soldOut(true) }),
      aRecord({ buyer: 3, scheduledAt: 1400, endedAt: 1500 }),
    ]

    expect(crowdNumbers(records, startsAt, 4)).toMatchObject({ winners: 2, earlierLoserShare: 0.5 })
  })

  it('leave out a buyer told a sold-out that may still change, and give no share until there is a loser', () => {
    const records = [aRecord({ buyer: 0 }), aRecord({ buyer: 1, scheduledAt: 1010, ...soldOut(false) })]

    expect(crowdNumbers(records, startsAt, 2)).toMatchObject({ winners: 1, earlierLoserShare: null })
  })

  it('give no p99 before any hold', () => {
    expect(crowdNumbers([aRecord({ ...soldOut(true) })], startsAt, 1)).toEqual({ buyers: 1, winners: 0, holdP99Ms: null, earlierLoserShare: null })
  })

  it('come out the same counted one finished request at a time as counted all at once', () => {
    const records = [
      aRecord({ buyer: 0, endedAt: 1200 }),
      aRecord({ buyer: 1, scheduledAt: 1010, ...soldOut(true) }),
      aRecord({ buyer: 2, scheduledAt: 1020, endedAt: 1320 }),
    ]
    const tally = new CrowdTally(startsAt)
    for (const record of records) tally.add(record)

    expect(tally.numbers(3)).toEqual(crowdNumbers(records, startsAt, 3))
  })
})

describe('writing the live numbers while the crowd runs', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const writes = () => ({ tick: vi.fn(() => Promise.resolve()), last: vi.fn(() => Promise.resolve()) })

  it('writes every interval while the work runs, once more at the end, and never again after', async () => {
    const write = writes()
    const work = Promise.withResolvers<string>()
    const done = writingWhile(
      () => work.promise,
      write,
      500,
      () => undefined,
    )

    await vi.advanceTimersByTimeAsync(1600)
    work.resolve('sent')
    expect(await done).toBe('sent')
    await vi.advanceTimersByTimeAsync(2000)

    expect(write.tick).toHaveBeenCalledTimes(3)
    expect(write.last).toHaveBeenCalledTimes(1)
  })

  it('stops writing and skips the last write when the work fails, and lets the failure through', async () => {
    const write = writes()
    const work = Promise.withResolvers<string>()
    const done = writingWhile(
      () => work.promise,
      write,
      500,
      () => undefined,
    )
    const failed = expect(done).rejects.toThrow('the proxy closed')

    await vi.advanceTimersByTimeAsync(600)
    work.reject(new Error('the proxy closed'))
    await failed
    await vi.advanceTimersByTimeAsync(2000)

    expect(write.tick).toHaveBeenCalledTimes(1)
    expect(write.last).not.toHaveBeenCalled()
  })

  it('reports a failed write without failing the work, the last write included', async () => {
    const failures: unknown[] = []
    const write = { tick: () => Promise.reject(new Error('redis is away')), last: () => Promise.reject(new Error('redis is still away')) }
    const work = Promise.withResolvers<string>()
    const done = writingWhile(
      () => work.promise,
      write,
      500,
      (error) => failures.push(error),
    )

    await vi.advanceTimersByTimeAsync(600)
    work.resolve('sent')

    expect(await done).toBe('sent')
    expect(failures.map((error) => (error instanceof Error ? error.message : error))).toEqual(['redis is away', 'redis is still away'])
  })
})
