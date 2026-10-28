import { describe, expect, it } from 'vitest'
import { labBuyer } from '../src/buyers.ts'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

describe('the lab buyers', () => {
  it('derive the same account and session from the same index, both as uuids, so the generator never reads them back', () => {
    expect(labBuyer(42)).toEqual(labBuyer(42))
    expect(labBuyer(42).accountId).toMatch(uuid)
    expect(labBuyer(42).sessionId).toMatch(uuid)
  })

  it('give every buyer an account and a session of its own, on a sample large enough to catch a derivation that keeps too few bits', () => {
    const ids = Array.from({ length: 2000 }, (_, index) => labBuyer(index)).flatMap((buyer) => [buyer.accountId, buyer.sessionId])

    expect(new Set(ids).size).toBe(ids.length)
  })
})
