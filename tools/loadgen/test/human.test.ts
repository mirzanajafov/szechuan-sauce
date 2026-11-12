import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, onTestFinished } from 'vitest'
import { now } from '../src/clock.ts'
import { actAsHuman, type Human } from '../src/human.ts'
import { ProxyLayer } from '../src/proxy.ts'
import type { Random } from '../src/random.ts'
import { Recorder } from '../src/records.ts'
import { aReservationView } from './builders.ts'
import { reply, startServer } from './server.ts'

const plain: Random = { next: () => 0.5, between: (min) => min, chance: () => false, lognormal: (median) => median }

const reservation = aReservationView()
const queuedAnswer = { outcome: 'queued', requestId: '7' }

async function humanAgainst(answer: (request: IncomingMessage, response: ServerResponse) => void, overrides: Partial<Human> = {}) {
  const server = await startServer(answer)
  onTestFinished(() => server.close())
  const proxy = new ProxyLayer([server.origin], 8)
  onTestFinished(() => proxy.close())
  const recorder = new Recorder(proxy)
  await actAsHuman({ buyer: 1, token: 'token', dropId: 7, arrivesAt: now(), endsAt: now() + 60_000, random: plain, ...overrides }, recorder)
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
