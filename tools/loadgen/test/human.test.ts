import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, onTestFinished } from 'vitest'
import { now } from '../src/clock.ts'
import { actAsHuman } from '../src/human.ts'
import { ProxyLayer } from '../src/proxy.ts'
import type { Random } from '../src/random.ts'
import { Recorder } from '../src/records.ts'
import { reply, startServer } from './server.ts'

const plain: Random = { next: () => 0.5, between: (min) => min, chance: () => false, lognormal: (median) => median }

const reservation = { id: 'r1', status: 'held', idempotencyKey: 'k', expiresAt: '2026-10-28T12:00:10.000Z', confirmedAt: null }

async function humanAgainst(answer: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = await startServer(answer)
  onTestFinished(() => server.close())
  const proxy = new ProxyLayer([server.origin], 8)
  onTestFinished(() => proxy.close())
  const recorder = new Recorder(proxy)
  await actAsHuman({ buyer: 1, token: 'token', dropId: 7, arrivesAt: now(), random: plain }, recorder)
  return recorder.records
}

function scripted(answers: Record<string, [number, unknown][]>) {
  return (request: IncomingMessage, response: ServerResponse): void => {
    const kind = request.url?.split('/').at(-1) ?? ''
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
})
