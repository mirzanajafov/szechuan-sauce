import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, onTestFinished } from 'vitest'
import { now } from '../src/clock.ts'
import { actAsHuman, type Human, type Habits, scriptHabits } from '../src/human.ts'
import { ProxyLayer } from '../src/proxy.ts'
import type { Random } from '../src/random.ts'
import { Recorder } from '../src/records.ts'
import type { SolveTimes } from '../src/solve-times.ts'
import { aReservationView } from './builders.ts'
import { reply, startServer } from './server.ts'

const plain: Random = { next: () => 0.5, between: (min) => min, chance: () => false, lognormal: (median) => median }

const reservation = aReservationView()
const queuedAnswer = { outcome: 'queued', requestId: '7' }

async function humanAgainst(answer: (request: IncomingMessage, response: ServerResponse) => void, overrides: Partial<Human> = {}, habits?: Habits) {
  const server = await startServer(answer)
  onTestFinished(() => server.close())
  const proxy = new ProxyLayer([server.origin], 8)
  onTestFinished(() => proxy.close())
  const recorder = new Recorder(proxy)
  await actAsHuman(
    {
      buyer: 1,
      client: { actor: 'human', address: '198.18.0.9' },
      token: 'token',
      dropId: 7,
      arrivesAt: now(),
      endsAt: now() + 60_000,
      random: plain,
      ...overrides,
    },
    recorder,
    habits,
  )
  return recorder.records
}

function kindOf(request: IncomingMessage): string {
  return request.url?.startsWith('/purchase-requests/') ? 'poll' : (request.url?.split('/').at(-1) ?? '')
}

function scripted(answers: Record<string, [number, unknown][]>) {
  return (request: IncomingMessage, response: ServerResponse): void => {
    const kind = kindOf(request)
    const [status, body] = answers[kind]?.shift() ?? [500, { error: 'unscripted' }]
    reply(response, status, body)
  }
}

describe('a simulated human', () => {
  it('retries a busy answer with the same key, and stops at a final sold out', async () => {
    const records = await humanAgainst(
      scripted({
        purchase: [
          [503, { outcome: 'busy', retryAfterMs: 0 }],
          [409, { outcome: 'sold_out', final: true }],
        ],
      }),
    )

    expect(records.map((record) => [record.type, record.status])).toEqual([
      ['purchase', 503],
      ['purchase', 409],
    ])
    expect(new Set(records.map((record) => record.key)).size).toBe(1)
  })

  it('presses again just after the start when it arrived too early, then pays for its hold', async () => {
    const startsAt = new Date(now() + 300).toISOString()
    const records = await humanAgainst(
      scripted({
        purchase: [
          [409, { outcome: 'not_started', startsAt }],
          [201, { outcome: 'held', reservation }],
        ],
        pay: [[200, { outcome: 'confirmed', reservation: { ...reservation, status: 'confirmed', confirmedAt: startsAt } }]],
      }),
    )

    expect(records.map((record) => record.type)).toEqual(['purchase', 'purchase', 'pay'])
    expect(records[1]?.scheduledAt).toBeGreaterThanOrEqual(Date.parse(startsAt))
  })

  it('pays once more with a new key after a declined payment, and cancels after a second decline', async () => {
    const records = await humanAgainst(
      scripted({
        purchase: [[201, { outcome: 'held', reservation }]],
        pay: [
          [402, { outcome: 'payment_failed' }],
          [402, { outcome: 'payment_failed' }],
        ],
        cancel: [[200, { outcome: 'cancelled', reservation: { ...reservation, status: 'cancelled' } }]],
      }),
    )

    const payments = records.filter((record) => record.type === 'pay')
    expect(records.map((record) => record.type)).toEqual(['purchase', 'pay', 'pay', 'cancel'])
    expect(payments[0]?.key).not.toBe(payments[1]?.key)
  })

  it('polls its queued request until a poll tells it its hold, and pays for that hold', async () => {
    const records = await humanAgainst(
      scripted({
        purchase: [[202, queuedAnswer]],
        poll: [[200, { outcome: 'held', reservation }]],
        pay: [[200, { outcome: 'confirmed', reservation: { ...reservation, status: 'confirmed', confirmedAt: reservation.expiresAt } }]],
      }),
    )

    expect(records.map((record) => [record.type, record.status])).toEqual([
      ['purchase', 202],
      ['poll', 200],
      ['pay', 200],
    ])
  })

  it('polls again at once after a poll that waited, backs off after one answered queued at once, stops at sold out, and records the request each poll asked about', async () => {
    const polls: [number, unknown, number][] = [
      [202, queuedAnswer, 1100],
      [202, queuedAnswer, 0],
      [200, { outcome: 'sold_out', final: true }, 0],
    ]
    const records = await humanAgainst(
      (request, response) => {
        if (kindOf(request) !== 'poll') {
          reply(response, 202, queuedAnswer)
          return
        }
        const [status, body, afterMs] = polls.shift() ?? [500, { error: 'unscripted' }, 0]
        setTimeout(() => {
          reply(response, status, body)
        }, afterMs)
      },
      { random: { ...plain, between: (_min, max) => max } },
    )

    const [, waited, prompt, last] = records
    if (!waited || !prompt || !last) throw new Error(`the human sent ${String(records.length)} requests, not 4`)
    expect(records.map((record) => record.type)).toEqual(['purchase', 'poll', 'poll', 'poll'])
    expect(records.map((record) => [record.key, record.requestId])).toEqual([
      [expect.stringMatching(/key-1$/), undefined],
      [null, '7'],
      [null, '7'],
      [null, '7'],
    ])
    expect(prompt.sentAt - waited.endedAt).toBeLessThan(300)
    expect(last.sentAt - prompt.endedAt).toBeGreaterThanOrEqual(400)
  })

  it("waits the server's retry-after before polling again after a poll answered busy", async () => {
    const records = await humanAgainst(
      scripted({
        purchase: [[202, queuedAnswer]],
        poll: [
          [503, { outcome: 'busy', retryAfterMs: 600 }],
          [200, { outcome: 'sold_out', final: true }],
        ],
      }),
    )

    const [, busy, next] = records
    if (!busy || !next) throw new Error(`the human sent ${String(records.length)} requests, not 3`)
    expect(next.sentAt - busy.endedAt).toBeGreaterThanOrEqual(550)
  })

  it('stops polling once its drop has ended and the allowance after the end has passed, though its request was never decided', async () => {
    const records = await humanAgainst(scripted({ purchase: [[202, queuedAnswer]] }), { endsAt: now() - 10_001 })

    expect(records.map((record) => record.type)).toEqual(['purchase'])
  })
})

describe('a simulated human in a room drop', () => {
  const room: SolveTimes = { device: 'a test phone', samplesMs: [50] }
  const issued = { challenge: 'a challenge', difficulty: 1, expiresAt: '2026-11-17T12:05:00.000Z' }
  const joined = { outcome: 'joined', ticket: 'a ticket' }
  const admitted = { outcome: 'admitted', admission: 'an admission', expiresAt: '2026-11-17T12:01:00.000Z' }

  async function roomHumanAgainst(answers: Record<string, [number, unknown][]>, habits?: Habits) {
    const arrivesAt = now() + 50
    const seen: { kind: string; headers: IncomingHttpHeaders }[] = []
    const answer = scripted(answers)
    const records = await humanAgainst(
      (request, response) => {
        seen.push({ kind: kindOf(request), headers: request.headers })
        answer(request, response)
      },
      { room, arrivesAt },
      habits,
    )
    const headersOf = (kind: string) => seen.filter((request) => request.kind === kind).map(({ headers }) => headers)
    return { records, headersOf, arrivesAt }
  }

  it("buys the moment it is admitted with a script's habits, where a human takes a moment", async () => {
    const { records } = await roomHumanAgainst(
      {
        challenge: [[201, issued]],
        join: [[201, joined]],
        status: [[200, admitted]],
        purchase: [[409, { outcome: 'sold_out', final: true }]],
      },
      scriptHabits,
    )

    const status = records.find((record) => record.type === 'status')
    expect(records.find((record) => record.type === 'purchase')?.scheduledAt).toBe(status?.endedAt)
  })

  it('joins as soon as the challenge is answered when the proof of work is off, with no phone solve to wait for', async () => {
    const { records } = await roomHumanAgainst({
      challenge: [[201, { ...issued, difficulty: 0 }]],
      join: [[201, joined]],
      status: [[200, admitted]],
      purchase: [[409, { outcome: 'sold_out', final: true }]],
    })

    const [challenge, join] = records
    expect(join?.scheduledAt).toBe(challenge?.endedAt)
  })

  it('asks for a challenge at its arrival, joins once its drawn solve time has passed, polls when it is told, and buys with its admission', async () => {
    const { records, headersOf, arrivesAt } = await roomHumanAgainst({
      challenge: [[201, issued]],
      join: [[201, joined]],
      status: [
        [200, { outcome: 'waiting', ahead: 3, retryAfterMs: 20 }],
        [429, { outcome: 'too_early', retryAfterMs: 10 }],
        [200, admitted],
      ],
      purchase: [[409, { outcome: 'sold_out', final: true }]],
    })

    const [challenge, join, firstPoll, secondPoll, thirdPoll, firstPress] = records
    expect(records.map((record) => record.type)).toEqual(['challenge', 'join', 'status', 'status', 'status', 'purchase'])
    expect(challenge?.scheduledAt).toBe(arrivesAt)
    expect(challenge?.sentAt).toBeGreaterThanOrEqual(arrivesAt)
    expect(join?.scheduledAt).toBe((challenge?.endedAt ?? 0) + 50)
    expect(firstPoll?.scheduledAt).toBe(join?.endedAt)
    expect(secondPoll?.scheduledAt).toBe((firstPoll?.endedAt ?? 0) + 20)
    expect(thirdPoll?.scheduledAt).toBe((secondPoll?.endedAt ?? 0) + 10)
    expect(firstPress?.scheduledAt).toBe((thirdPoll?.endedAt ?? 0) + 200)
    expect(headersOf('status').map(({ ticket }) => ticket)).toEqual(['a ticket', 'a ticket', 'a ticket'])
    expect(headersOf('purchase').map(({ admission }) => admission)).toEqual(['an admission'])
  })

  it('mints its own challenge at its arrival instead of asking the API, and joins once the drawn solve time after it has passed', async () => {
    const arrivesAt = now() + 50
    const mintedAt: number[] = []
    const mintChallenge = () => {
      mintedAt.push(now())
      return issued
    }
    const records = await humanAgainst(
      scripted({ join: [[201, joined]], status: [[200, admitted]], purchase: [[409, { outcome: 'sold_out', final: true }]] }),
      { room, arrivesAt, mintChallenge },
      scriptHabits,
    )

    expect(records.map((record) => record.type)).toEqual(['join', 'status', 'purchase'])
    expect(mintedAt).toHaveLength(1)
    expect(mintedAt[0]).toBeGreaterThanOrEqual(arrivesAt)
    expect(records[0]?.scheduledAt).toBe(arrivesAt + 50)
  })

  it('stays in the line through a sold out that is not final, asks again when it is told, and buys once a unit comes back to it', async () => {
    const { records } = await roomHumanAgainst({
      challenge: [[201, issued]],
      join: [[201, joined]],
      status: [
        [409, { outcome: 'sold_out', final: false, ahead: 2, retryAfterMs: 40 }],
        [200, admitted],
      ],
      purchase: [[409, { outcome: 'sold_out', final: true }]],
    })

    const [, , soldOutForNow, admittedPoll] = records
    expect(records.map((record) => record.type)).toEqual(['challenge', 'join', 'status', 'status', 'purchase'])
    expect(admittedPoll?.scheduledAt).toBe((soldOutForNow?.endedAt ?? 0) + 40)
  })

  it('retries a busy join and a busy poll after the time they name, and leaves without buying once its turn lapsed', async () => {
    const busy = { outcome: 'busy', retryAfterMs: 30 }
    const { records } = await roomHumanAgainst({
      challenge: [[201, issued]],
      join: [
        [503, busy],
        [201, joined],
      ],
      status: [
        [503, busy],
        [200, { outcome: 'lapsed' }],
      ],
    })

    const [, firstJoin, secondJoin, firstPoll, secondPoll] = records
    expect(records.map((record) => [record.type, record.status])).toEqual([
      ['challenge', 201],
      ['join', 503],
      ['join', 201],
      ['status', 503],
      ['status', 200],
    ])
    expect(secondJoin?.scheduledAt).toBe((firstJoin?.endedAt ?? 0) + 30)
    expect(secondPoll?.scheduledAt).toBe((firstPoll?.endedAt ?? 0) + 30)
  })

  it.each([
    [
      'a challenge refused because the drop has no room or has ended',
      { challenge: [[409, { message: 'drop 7 has ended, so it admits nobody', statusCode: 409 }]] },
      ['challenge'],
    ],
    ['a malformed join', { join: [[400, { message: 'a join needs a challenge and its solution', statusCode: 400 }]] }, ['challenge', 'join']],
    [
      'a poll refused for its ticket',
      { join: [[201, joined]], status: [[403, { outcome: 'refused', reason: 'not a ticket' }]] },
      ['challenge', 'join', 'status'],
    ],
  ] satisfies [string, Record<string, [number, unknown][]>, string[]][])('takes %s as final, without retrying it', async (_, answers, types) => {
    const { records } = await roomHumanAgainst({ challenge: [[201, issued]], ...answers })

    expect(records.map((record) => record.type)).toEqual(types)
  })

  it('fails loudly when the API asks for more proof of work than the lab solves', async () => {
    await expect(roomHumanAgainst({ challenge: [[201, { ...issued, difficulty: 18 }]] })).rejects.toThrow(
      'the API asked for 18 bits of proof of work, and the lab solves at most 1',
    )
  })

  it.each([
    ['a refused join', { join: [[403, { outcome: 'refused', reason: 'not solved' }]] }, ['challenge', 'join']],
    ['a join before the room opens', { join: [[409, { outcome: 'not_open', opensAt: '2026-11-17T12:00:00.000Z' }]] }, ['challenge', 'join']],
    ['a join after the end', { join: [[409, { outcome: 'ended' }]] }, ['challenge', 'join']],
    ['a final sold out', { join: [[201, joined]], status: [[200, { outcome: 'sold_out', final: true }]] }, ['challenge', 'join', 'status']],
    ['a poll after the end', { join: [[201, joined]], status: [[409, { outcome: 'ended' }]] }, ['challenge', 'join', 'status']],
  ] satisfies [string, Record<string, [number, unknown][]>, string[]][])('stops at %s without buying', async (_, answers, types) => {
    const { records } = await roomHumanAgainst({ challenge: [[201, issued]], ...answers })

    expect(records.map((record) => record.type)).toEqual(types)
  })
})
