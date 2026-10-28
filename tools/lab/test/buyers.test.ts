import { describe, expect, it } from 'vitest'
import { bots, humans, labBuyer } from '../src/buyers.ts'

describe('the lab buyers', () => {
  it('derive the same account and session from the same index, so the generator never reads them back', () => {
    expect(labBuyer(42)).toEqual(labBuyer(42))
    expect(labBuyer(42).accountId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  it('never give two buyers the same account or session', () => {
    const ids = new Set(Array.from({ length: humans + bots }, (_, index) => labBuyer(index)).flatMap((buyer) => [buyer.accountId, buyer.sessionId]))

    expect(ids.size).toBe(2 * (humans + bots))
  })
})
