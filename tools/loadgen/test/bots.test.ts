import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { fields } from '@szechuan/contracts'
import { describe, expect, it, onTestFinished } from 'vitest'
import { botAddress, fleetLoad } from '../src/bots.ts'
import { now } from '../src/clock.ts'
import { humans, labBuyer, labTokens } from '../src/lab-buyers.ts'
import { ProxyLayer } from '../src/proxy.ts'
import { Recorder, type RequestRecord } from '../src/records.ts'
import { aReservationView } from './builders.ts'
import { reply, startServer } from './server.ts'

const sessionKey = `k:${Buffer.alloc(32, 7).toString('base64')}`
const sign = labTokens(sessionKey)
const ticketOf = (key: number) => `k.${Buffer.from(JSON.stringify({ drop: 7, account: 'a', session: 's', key })).toString('base64url')}.signature`
const addresses = 2
const firstHammer = humans
const firstBypass = humans + 20
const firstTwin = humans + 30
const firstSwarm = humans + 40
const soldOut = { outcome: 'sold_out', final: true }
const solveTimes = { device: 'a test script', samplesMs: [5] } as const

interface Heard {
  path: string
  headers: IncomingHttpHeaders
  body: string
}

interface Options {
  owns: (slot: number) => boolean
  room?: boolean
  signsUp?: boolean
  swarmLeadMs?: number
  startsInMs?: number
  opensBeforeMs?: number
}

async function fleetAgainst(
  answer: (heard: Heard, response: ServerResponse, startsAt: number) => void,
  { owns, room = false, signsUp = false, swarmLeadMs = 0, startsInMs = 2100, opensBeforeMs = 0 }: Options,
) {
  const heard: Heard[] = []
  const startsAt = now() + startsInMs
  const opensAt = startsAt - opensBeforeMs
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
  const load = fleetLoad(
    { addresses, signsUp, swarmLeadMs },
    { dropId: 7, opensAt, startsAt, endsAt: startsAt + 60_000, ...(room && { room: solveTimes }), owns, sign },
  )
  await load.send(recorder)
  return { records: recorder.records, heard, signedUp: load.signedUp, opensAt, startsAt }
}

function forwardedOf({ headers }: Heard): string[] {
  return String(headers['x-forwarded-for']).split(', ')
}

function forgedInFrontOf(heard: Heard, address: string): boolean {
  const [forged, own, ...rest] = forwardedOf(heard)
  return rest.length === 0 && own === address && forged !== undefined && forged !== address
}

function signUpCounter() {
  let made = 0
  return (response: ServerResponse) => {
    made += 1
    reply(response, 201, { accountId: `account-${String(made)}`, token: `token-${String(made)}` })
  }
}

function tokenOf(records: readonly RequestRecord[], buyer: number): string | undefined {
  const { token } = fields(records.find((record) => record.type === 'signup' && record.buyer === buyer && record.status === 201)?.answer) ?? {}
  return typeof token === 'string' ? token : undefined
}

describe('a fleet', () => {
  it('takes its addresses from 100.64.0.0/10, apart from the humans and the trusted range', () => {
    expect(botAddress(0)).toBe('100.64.0.0')
    expect(botAddress(999)).toBe('100.64.3.231')
  })

  it("names its first real send as the shard's first arrival, keyed to when the drop opens, so the warm-up ends before the bots begin", () => {
    const startsAt = 1_000_000
    const firstArrival = (owned: number, { room = false, signsUp = false, swarmLeadMs = 0 } = {}) =>
      fleetLoad(
        { addresses, signsUp, swarmLeadMs },
        {
          dropId: 7,
          opensAt: room ? startsAt - 60_000 : startsAt,
          startsAt,
          endsAt: startsAt + 60_000,
          ...(room && { room: solveTimes }),
          owns: (slot) => slot === owned,
          sign,
        },
      ).firstArrival

    expect(firstArrival(firstHammer)).toBe(startsAt - 2000)
    expect(firstArrival(firstHammer, { room: true })).toBe(startsAt - 2000)
    expect(firstArrival(firstHammer, { signsUp: true })).toBe(startsAt - 10_000)
    expect(firstArrival(firstHammer, { room: true, signsUp: true })).toBe(startsAt - 70_000)
    expect(firstArrival(firstBypass, { room: true })).toBe(startsAt - 60_000 + 100)
    expect(firstArrival(firstBypass, { room: true, signsUp: true })).toBe(startsAt - 70_000)
    expect(firstArrival(firstBypass)).toBeUndefined()
    expect(firstArrival(firstSwarm + 1)).toBe(startsAt + 0.5)
    expect(firstArrival(firstSwarm + 1, { swarmLeadMs: 150 })).toBe(startsAt - 150 + 0.5)
    expect(firstArrival(firstHammer, { swarmLeadMs: 150 })).toBe(startsAt - 2000)
    expect(firstArrival(firstSwarm + 1, { room: true })).toBe(startsAt - 60_000 + 100 + 0.5)
    expect(firstArrival(1, { signsUp: true })).toBe(startsAt - 10_000 + 0.5)
    expect(firstArrival(1, { room: true, signsUp: true })).toBe(startsAt - 70_000 + 0.5)
    expect(firstArrival(-1)).toBeUndefined()
  })
})

describe('the hammer', () => {
  it('presses every 10 ms from 2 s before the start from an address of its own, never through the room, and pays once, the moment it holds', async () => {
    const { records, heard, startsAt } = await fleetAgainst(
      ({ path }, response, startsAt) => {
        if (path.endsWith('/pay')) reply(response, 200, { outcome: 'confirmed', reservation: aReservationView({ status: 'confirmed' }) })
        else if (now() < startsAt) reply(response, 409, { outcome: 'not_started', startsAt: new Date(startsAt).toISOString() })
        else
          setTimeout(() => {
            reply(response, 201, { outcome: 'held', reservation: aReservationView() })
          }, 200)
      },
      { owns: (slot) => slot === firstHammer },
    )

    const presses = records.filter((record) => record.type === 'purchase')
    const pays = records.filter((record) => record.type === 'pay')
    expect(records.every((record) => record.actor === 'hammer' && record.buyer === firstHammer)).toBe(true)
    expect(presses[0]?.scheduledAt).toBe(startsAt - 2000)
    expect(presses.slice(1, 50).every((press, index) => press.scheduledAt - (presses[index]?.scheduledAt ?? 0) === 10)).toBe(true)
    expect(pays).toHaveLength(1)
    expect(pays[0]?.sentAt).toBeLessThan(Math.max(...presses.map((press) => press.endedAt)))
    expect(heard.some(({ path }) => path.includes('/room/'))).toBe(false)
    expect(heard.every((one) => forgedInFrontOf(one, botAddress(addresses)))).toBe(true)
  })
})

describe('the swarm', () => {
  it('arrives open-loop at 2,000 a second rather than all in one millisecond, each request with a forged entry in front', async () => {
    const { records, heard, startsAt } = await fleetAgainst(
      (_, response) => {
        reply(response, 409, soldOut)
      },
      {
        owns: (slot) => slot >= firstSwarm && slot < firstSwarm + 3,
        startsInMs: 200,
      },
    )

    expect(records.toSorted((a, b) => a.buyer - b.buyer).map((record) => [record.buyer, record.type, record.scheduledAt - startsAt])).toEqual([
      [firstSwarm, 'purchase', 0],
      [firstSwarm + 1, 'purchase', 0.5],
      [firstSwarm + 2, 'purchase', 1],
    ])
    expect(records.every((record) => record.sentAt >= record.scheduledAt)).toBe(true)
    expect(heard.every((one) => forgedInFrontOf(one, botAddress(0)) || forgedInFrontOf(one, botAddress(1)))).toBe(true)
  })

  it('presses its lead ahead of the start without a room, every account of an address at once, and keeps the 2,000 a second from there', async () => {
    const signedUpNow = signUpCounter()
    const { records, startsAt } = await fleetAgainst(
      ({ path }, response) => {
        if (path === '/sessions') signedUpNow(response)
        else reply(response, 409, soldOut)
      },
      { owns: (slot) => slot < addresses, signsUp: true, swarmLeadMs: 150, startsInMs: 400 },
    )

    const presses = records.filter((record) => record.type === 'purchase')
    expect(presses.length).toBeGreaterThan(addresses)
    expect(new Set(presses.map((press) => press.scheduledAt - startsAt))).toEqual(new Set([-150, -149.5]))
  })

  it("presses again at the start itself after a not_started when it has a lead, and a human moment after it without one, as e4's swarm did", async () => {
    const retryOf = async (swarmLeadMs: number) => {
      const told = new Set<string>()
      const { records, startsAt } = await fleetAgainst(
        ({ headers }, response, startsAt) => {
          const account = String(headers.authorization)
          if (told.has(account)) reply(response, 409, soldOut)
          else {
            told.add(account)
            reply(response, 409, { outcome: 'not_started', startsAt: new Date(startsAt).toISOString() })
          }
        },
        { owns: (slot) => slot === firstSwarm, swarmLeadMs, startsInMs: 400 },
      )
      const [first, second] = records.filter((record) => record.type === 'purchase')
      if (!first || !second) throw new Error('the swarm pressed fewer than twice')
      return { first, second, startsAt }
    }

    const leading = await retryOf(150)
    expect(leading.first.scheduledAt - leading.startsAt).toBe(-150)
    expect(Math.abs(leading.second.scheduledAt - leading.startsAt)).toBeLessThan(1)
    const fromTheStart = await retryOf(0)
    expect(fromTheStart.first.scheduledAt).toBe(fromTheStart.startsAt)
    expect(fromTheStart.second.scheduledAt).toBeGreaterThan(fromTheStart.first.endedAt + 10)
  })

  it('signs each address up until the account limit refuses it, retrying a busy answer, and buys with every account it got', async () => {
    const triesFrom = new Map<string, number>()
    const signedUpNow = signUpCounter()
    const { records, signedUp } = await fleetAgainst(
      (one, response) => {
        if (one.path !== '/sessions') {
          reply(response, 409, soldOut)
          return
        }
        const from = forwardedOf(one).at(-1) ?? ''
        const tries = (triesFrom.get(from) ?? 0) + 1
        triesFrom.set(from, tries)
        if (tries === 1) reply(response, 503, { outcome: 'busy', retryAfterMs: 10 })
        else if (tries <= 4) signedUpNow(response)
        else reply(response, 429, { outcome: 'rate_limited', retryAfterMs: 3_600_000 })
      },
      { owns: (slot) => slot < addresses, signsUp: true, startsInMs: 200 },
    )

    expect(records.filter((record) => record.type === 'signup')).toHaveLength(10)
    expect(new Set(signedUp.map(({ accountId }) => accountId)).size).toBe(6)
    expect(records.filter((record) => record.type === 'purchase' && record.actor === 'swarm')).toHaveLength(6)
  })
})

describe('the swarm in a room drop', () => {
  it('signs up before the room opens and joins only once it has', async () => {
    const signedUpNow = signUpCounter()
    const { records, opensAt } = await fleetAgainst(
      ({ path }, response) => {
        if (path === '/sessions') signedUpNow(response)
        else if (path.endsWith('/challenge')) reply(response, 201, { challenge: 'a challenge', difficulty: 0, expiresAt: '2026-11-18T12:05:00.000Z' })
        else reply(response, 409, soldOut)
      },
      { owns: (slot) => slot === 0, room: true, signsUp: true, opensBeforeMs: 1500 },
    )

    const signUps = records.filter((record) => record.type === 'signup' && record.status === 201)
    const challenges = records.filter((record) => record.type === 'challenge')
    expect(signUps.length).toBeGreaterThan(0)
    expect(signUps.every((record) => record.endedAt < opensAt)).toBe(true)
    expect(challenges).toHaveLength(signUps.length)
    expect(challenges.every((record) => record.scheduledAt > opensAt)).toBe(true)
  })

  it('sends no room request at or before the room opens, from the bypass or the swarm', async () => {
    const { records, opensAt } = await fleetAgainst(
      ({ path }, response) => {
        if (path.endsWith('/challenge')) reply(response, 201, { challenge: 'a challenge', difficulty: 0, expiresAt: '2026-11-18T12:05:00.000Z' })
        else if (path.endsWith('/join')) reply(response, 201, { outcome: 'joined', ticket: ticketOf(7) })
        else reply(response, 409, soldOut)
      },
      { owns: (slot) => slot === firstBypass + 1 || (slot >= firstSwarm && slot < firstSwarm + 3), room: true, opensBeforeMs: 1500 },
    )
    const roomRequests = records.filter((record) => record.type === 'challenge' || record.type === 'join' || record.type === 'status')

    expect(new Set(roomRequests.map((record) => record.actor))).toEqual(new Set(['bypass', 'swarm']))
    expect(roomRequests.every((record) => record.scheduledAt > opensAt)).toBe(true)
  })
})

describe('every bot with the account limit on', () => {
  it('signs up for its account first, the hammer, the bypass and its twin included, and acts with the account it got', async () => {
    const signedUpNow = signUpCounter()
    const { records, heard, signedUp } = await fleetAgainst(
      ({ path }, response) => {
        if (path === '/sessions') signedUpNow(response)
        else if (path.endsWith('/challenge')) reply(response, 201, { challenge: 'a challenge', difficulty: 0, expiresAt: '2026-11-18T12:05:00.000Z' })
        else if (path.endsWith('/join')) reply(response, 201, { outcome: 'joined', ticket: ticketOf(7) })
        else reply(response, 409, soldOut)
      },
      { owns: (slot) => slot === firstHammer || slot === firstBypass, room: true, signsUp: true, startsInMs: 2100 },
    )

    expect(signedUp.map(({ buyer }) => buyer).toSorted((a, b) => a - b)).toEqual([firstHammer, firstBypass, firstTwin])
    const hammerPresses = heard.filter(({ path }) => path.endsWith('/purchase'))
    expect(hammerPresses.length).toBeGreaterThan(0)
    expect(hammerPresses.every(({ headers }) => headers.authorization === `Bearer ${String(tokenOf(records, firstHammer))}`)).toBe(true)
    expect(heard.find(({ path }) => path.endsWith('/join'))?.headers.authorization).toBe(`Bearer ${String(tokenOf(records, firstTwin))}`)
  })
})

describe('the bypass', () => {
  const challenge = { challenge: 'a challenge', difficulty: 1, expiresAt: '2026-11-18T12:05:00.000Z' }

  it('tries one trick each from an address of its own, after solving at script speed, and every request carries a forged entry in front', async () => {
    const firstTwinBearer = (index: number) => `Bearer ${sign(labBuyer(firstTwin + index))}`
    const twinAuthorizations = new Set([0, 1, 2, 3].map(firstTwinBearer))
    const { heard, records } = await fleetAgainst(
      ({ path }, response) => {
        const answers: [string, number, unknown][] = [
          ['/challenge', 201, challenge],
          ['/join', 201, { outcome: 'joined', ticket: ticketOf(7) }],
          ['/status', 200, { outcome: 'admitted', admission: 'an admission', expiresAt: '2026-11-18T12:01:00.000Z' }],
          ['/purchase', 403, { outcome: 'not_admitted' }],
        ]
        const [, status, body] = answers.find(([end]) => path.endsWith(end)) ?? ['', 404, {}]
        reply(response, status, body)
      },
      { owns: (slot) => slot >= firstBypass && slot < firstBypass + 4, room: true, startsInMs: 200 },
    )
    const ownAddresses = new Set([0, 1, 2, 3].map((index) => botAddress(addresses + 20 + index)))
    const challengedAt = new Map(records.filter((record) => record.type === 'challenge').map((record) => [record.buyer, record.endedAt]))
    const botOf = (buyer: number) => (buyer >= firstTwin ? buyer - 10 : buyer)

    expect(heard.every((one) => [...ownAddresses].some((address) => forgedInFrontOf(one, address)))).toBe(true)
    expect(records.filter((record) => record.type === 'join').every((join) => join.scheduledAt > (challengedAt.get(botOf(join.buyer)) ?? Infinity))).toBe(true)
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

  it('keeps the bot that passes its admission on polling through a sold out that is not final, and hands the admission over once it comes', async () => {
    let polls = 0
    const admitted = { outcome: 'admitted', admission: 'an admission', expiresAt: '2026-11-18T12:01:00.000Z' }
    const { heard } = await fleetAgainst(
      ({ path }, response) => {
        if (path.endsWith('/status')) {
          polls += 1
          if (polls === 1) reply(response, 409, { outcome: 'sold_out', final: false, ahead: 2, retryAfterMs: 20 })
          else reply(response, 200, admitted)
          return
        }
        const answers: [string, number, unknown][] = [
          ['/challenge', 201, challenge],
          ['/join', 201, { outcome: 'joined', ticket: ticketOf(7) }],
          ['/purchase', 403, { outcome: 'not_admitted' }],
        ]
        const [, status, body] = answers.find(([end]) => path.endsWith(end)) ?? ['', 404, {}]
        reply(response, status, body)
      },
      { owns: (slot) => slot === firstBypass + 3, room: true, startsInMs: 200 },
    )

    expect(heard.filter(({ path }) => path.endsWith('/status'))).toHaveLength(2)
    expect(heard.some(({ path, headers }) => path.endsWith('/purchase') && headers.admission === 'an admission')).toBe(true)
  })

  it("refuses a proof of work harder than the lab's, as a human does", async () => {
    await expect(
      fleetAgainst(
        (_, response) => {
          reply(response, 201, { ...challenge, difficulty: 2 })
        },
        {
          owns: (slot) => slot === firstBypass,
          room: true,
          startsInMs: 200,
        },
      ),
    ).rejects.toThrow('the API asked for 2 bits of proof of work')
  })
})
