import { describe, expect, it } from 'vitest'
import { bots, humans, labBuyer } from '../src/buyers.ts'

describe('the lab buyers', () => {
  it('derive the same account and session from the same index, so the generator never reads them back', () => {
    expect(labBuyer(42)).toEqual(labBuyer(42))
    expect(labBuyer(42).accountId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  it('seed accounts and sessions apart, so an account id never equals a session id', () => {
    const sample = [0, 1, 2, humans - 1, humans, humans + bots - 1].map(labBuyer)
    const ids = sample.flatMap((buyer) => [buyer.accountId, buyer.sessionId])

    expect(new Set(ids).size).toBe(ids.length)
  })
})
