import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, onTestFinished } from 'vitest'
import { botAddress, fleetLoad, fleetOf } from '../src/bots.ts'
import { now } from '../src/clock.ts'
import { humans, labBuyer, labTokens } from '../src/lab-buyers.ts'
import { ProxyLayer } from '../src/proxy.ts'
import { Recorder } from '../src/records.ts'
import { aReservationView } from './builders.ts'
import { reply, startServer } from './server.ts'

const sessionKey = `k:${Buffer.alloc(32, 7).toString('base64')}`
const sign = labTokens(sessionKey)
const ticketOf = (key: number) => `k.${Buffer.from(JSON.stringify({ drop: 7, account: 'a', session: 's', key })).toString('base64url')}.signature`

interface Heard {
  path: string
  headers: IncomingHttpHeaders
  body: string
}

async function fleetAgainst(
  answer: (heard: Heard, response: ServerResponse, startsAt: number) => void,
  { owns, room = false, signsUp = false, startsInMs = 2100 }: { owns: (slot: number) => boolean; room?: boolean; signsUp?: boolean; startsInMs?: number },
) {
  const heard: Heard[] = []
  const startsAt = now() + startsInMs
  const server = await startServer((request: IncomingMessage, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))
    request.on('end', () => {
      const one = { path: request.url ?? '', headers: request.headers, body }
      heard.push(one)
      answer(one, response, startsAt)
    })
  })
  onTestFinished(() => server.close())
  const proxy = new ProxyLayer([server.origin], 16)
  onTestFinished(() => proxy.close())
  const recorder = new Recorder(proxy)
  const load = fleetLoad({ addresses: 2, signsUp }, { dropId: 7, startsAt, endsAt: startsAt + 60_000, room, owns, sign })
  await load.send(recorder)
  return { records: recorder.records, heard, signedUp: load.signedUp, startsAt }
}

describe('a fleet', () => {
  it("is read from the generator's sixth argument, with :signup when the account limit is on", () => {
    expect(fleetOf(undefined, 'usage')).toBeUndefined()
    expect(fleetOf('1000', 'usage')).toEqual({ addresses: 1000, signsUp: false })
    expect(fleetOf('20:signup', 'usage')).toEqual({ addresses: 20, signsUp: true })
    expect(() => fleetOf('20:sometimes', 'usage')).toThrow('usage')
    expect(() => fleetOf('none', 'usage')).toThrow('usage')
  })

  it('takes its addresses from 100.64.0.0/10, apart from the humans and the trusted range', () => {
    expect(botAddress(0)).toBe('100.64.0.0')
    expect(botAddress(999)).toBe('100.64.3.231')
  })
})

describe('the hammer', () => {
  it('presses every 10 ms from 2 s before the start, never through the room, and pays once when it holds', async () => {
    const hammer = humans
    const { records, heard, startsAt } = await fleetAgainst(
      ({ path }, response, startsAt) => {
        if (path.endsWith('/pay')) reply(response, 200, { outcome: 'confirmed', reservation: aReservationView({ status: 'confirmed' }) })
        else if (now() < startsAt) reply(response, 409, { outcome: 'not_started', startsAt: new Date(startsAt).toISOString() })
        else reply(response, 201, { outcome: 'held', reservation: aReservationView() })
      },
      { owns: (slot) => slot === hammer },
    )

    const presses = records.filter((record) => record.type === 'purchase')
    expect(records.every((record) => record.actor === 'hammer' && record.buyer === hammer)).toBe(true)
    expect(presses[0]?.scheduledAt).toBe(startsAt - 2000)
    expect(presses.slice(1, 50).every((press, index) => press.scheduledAt - (presses[index]?.scheduledAt ?? 0) === 10)).toBe(true)
    expect(records.filter((record) => record.type === 'pay')).toHaveLength(1)
    expect(heard.some(({ path }) => path.includes('/room/'))).toBe(false)
    expect(heard[0]?.headers['x-forwarded-for']).toBe(botAddress(0))
  })
})

describe('the swarm', () => {
  it('signs each address up until it is refused, prints every account it got, and buys with them', async () => {
    const madeFrom = new Map<string, number>()
    const { records, signedUp } = await fleetAgainst(
      ({ path, headers }, response) => {
        const from = String(headers['x-forwarded-for'])
        if (path === '/sessions') {
          const made = madeFrom.get(from) ?? 0
          if (made === 3) {
            reply(response, 429, { outcome: 'rate_limited', retryAfterMs: 3_600_000 })
            return
          }
          madeFrom.set(from, made + 1)
          reply(response, 201, { accountId: `account-${from}-${String(made)}`, token: `token-${from}-${String(made)}` })
          return
        }
        reply(response, 409, { outcome: 'sold_out', final: true })
      },
      { owns: (slot) => slot < 2, signsUp: true, startsInMs: 200 },
    )

    expect(records.filter((record) => record.type === 'signup')).toHaveLength(8)
    expect(signedUp).toHaveLength(6)
    expect(new Set(signedUp.map(({ accountId }) => accountId)).size).toBe(6)
    expect(records.filter((record) => record.type === 'purchase' && record.actor === 'swarm')).toHaveLength(6)
  })
})

describe('the bypass', () => {
  it('tries one trick each, and every request it sends carries a forged entry in front of its own address', async () => {
    const firstBypass = humans + 20
    const firstTwin = humans + 30
    const { heard } = await fleetAgainst(
      ({ path }, response) => {
        const answers: [string, number, unknown][] = [
          ['/challenge', 201, { challenge: 'a challenge', difficulty: 0, expiresAt: '2026-11-18T12:05:00.000Z' }],
          ['/join', 201, { outcome: 'joined', ticket: ticketOf(7) }],
          ['/status', 200, { outcome: 'admitted', admission: 'an admission', expiresAt: '2026-11-18T12:01:00.000Z' }],
          ['/purchase', 403, { outcome: 'not_admitted' }],
        ]
        const [, status, body] = answers.find(([end]) => path.endsWith(end)) ?? ['', 404, {}]
        reply(response, status, body)
      },
      { owns: (slot) => slot >= firstBypass && slot < firstBypass + 4, room: true, startsInMs: 200 },
    )
    const twinAuthorizations = new Set([0, 1, 2, 3].map((index) => `Bearer ${sign(labBuyer(firstTwin + index))}`))
    const forwarded = heard.map(({ headers }) => String(headers['x-forwarded-for']).split(', '))

    expect(forwarded.every((entries) => entries.length === 2 && entries[1]?.startsWith('100.64.') && entries[0] !== entries[1])).toBe(true)
    expect(heard.some(({ path, headers }) => path.endsWith('/join') && twinAuthorizations.has(String(headers.authorization)))).toBe(true)
    expect(
      heard.some(({ path, headers }) => path.endsWith('/status') && twinAuthorizations.has(String(headers.authorization)) && headers.ticket === ticketOf(7)),
    ).toBe(true)
    expect(heard.some(({ path, headers }) => path.endsWith('/status') && headers.ticket === ticketOf(0))).toBe(true)
    expect(
      heard.some(
        ({ path, headers }) => path.endsWith('/purchase') && twinAuthorizations.has(String(headers.authorization)) && headers.admission === 'an admission',
      ),
    ).toBe(true)
  })
})
