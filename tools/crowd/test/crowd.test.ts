import { claimsOf, labBuyer } from '@szechuan/loadgen'
import { describe, expect, it } from 'vitest'
import { challengeMinter, crowdBuyer, sessionSigner } from '../src/buyers.ts'
import { arrivalsOf, humansOf, type Signers } from '../src/crowd.ts'
import type { DemoDrop } from '../src/drops.ts'

const sessionKey = `k1:${Buffer.alloc(32, 1).toString('base64')}`
const startsAt = Date.parse('2026-11-19T10:00:15.000Z')

function aDemoDrop(overrides: Partial<DemoDrop> = {}): DemoDrop {
  return { id: 42, approach: 'update', room: false, opensAt: startsAt - 15_000, startsAt, endsAt: startsAt + 120_000, ...overrides }
}

const signers: Signers = { session: sessionSigner(sessionKey), challenge: challengeMinter(sessionKey, () => startsAt) }

const size = { buyers: 4, windowMs: 2000, earlyShare: 0.5 }

describe("the crowd's buyers", () => {
  it('are accounts of their own, never the lab buyers with the same number', () => {
    const ids = (index: number) => [crowdBuyer(index).accountId, crowdBuyer(index).sessionId]

    expect(new Set([...ids(0), ...ids(1), labBuyer(0).accountId, labBuyer(0).sessionId, labBuyer(1).accountId])).toHaveProperty('size', 7)
    expect(crowdBuyer(3)).toEqual(crowdBuyer(3))
  })

  it('arrive at a steady rate across the window from the start', () => {
    expect(arrivalsOf(aDemoDrop(), size)).toEqual([0, 500, 1000, 1500])
  })

  it('come partly before the start on a room drop, the share the configuration names, spread over the time the room is open', () => {
    const arrivals = arrivalsOf(aDemoDrop({ room: true }), size)

    expect(arrivals.filter((offset) => offset < 0)).toHaveLength(2)
    expect(Math.min(...arrivals)).toBeGreaterThanOrEqual(-15_000)
  })

  it('send nobody who would arrive after the drop ends', () => {
    const humans = humansOf(aDemoDrop({ endsAt: startsAt + 1200 }), size, signers)

    expect(humans.map((human) => human.arrivesAt - startsAt)).toEqual([0, 500, 1000])
  })

  it('carry signed sessions for their own accounts, and addresses in the benchmarking block 198.18.0.0/15', () => {
    const humans = humansOf(aDemoDrop(), size, signers)

    expect(humans.map((human) => claimsOf(human.token))).toEqual(
      [0, 1, 2, 3].map((index) => ({ purpose: 'session', sessionId: crowdBuyer(index).sessionId, accountId: crowdBuyer(index).accountId })),
    )
    expect(humans.every(({ client }) => /^198\.1[89]\.\d+\.\d+$/.test(client.address))).toBe(true)
  })

  it('bring their own challenge on a room drop only, for their own session, at the lab difficulty and lasting no longer than the drop', () => {
    const [plain] = humansOf(aDemoDrop(), size, signers)
    const [inRoom] = humansOf(aDemoDrop({ room: true, endsAt: startsAt + 60_000 }), size, signers)
    const issued = inRoom?.mintChallenge?.()

    expect(plain?.mintChallenge).toBeUndefined()
    expect(issued).toMatchObject({ difficulty: 1, expiresAt: new Date(startsAt + 60_000).toISOString() })
    expect(claimsOf(issued?.challenge ?? '')).toMatchObject({ purpose: 'challenge', drop: 42, session: crowdBuyer(0).sessionId, difficulty: 1 })
  })
})
