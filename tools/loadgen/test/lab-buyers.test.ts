import { describe, expect, it } from 'vitest'
import { bots, humanClient, humans, labBuyer } from '../src/lab-buyers.ts'

const last = humans + bots - 1

describe('the lab buyers', () => {
  it('derive the ids the template was built with, so the generator never has to read them back', () => {
    expect(labBuyer(0)).toEqual({ accountId: '0e877de7-9f70-6bc1-e9d4-0df6b10f0a9c', sessionId: '95a54135-96d9-6acc-89af-63909c80abdb' })
    expect(labBuyer(last)).toEqual({ accountId: 'c4f6a4bc-c439-f4a4-ca8b-a06e523dd6e7', sessionId: '6b566aaf-845e-35fb-f831-7b78deaf4d54' })
  })

  it('write ids in the form Postgres stores as uuid', () => {
    const { accountId, sessionId } = labBuyer(42)

    for (const id of [accountId, sessionId]) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  it('give every buyer, human or bot, ids of its own', () => {
    const indices = [...Array.from({ length: 2000 }, (_, step) => Math.floor((step * last) / 1999)), humans - 1, humans]
    const ids = [...new Set(indices)].map(labBuyer).flatMap((buyer) => [buyer.accountId, buyer.sessionId])

    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe("a human's address", () => {
  it('is the same for a buyer in every shard and every run, so a few humans share each of about 40,000, as behind home routers', () => {
    const addresses = Array.from({ length: 200_000 }, (_, buyer) => humanClient(buyer).address)

    expect(humanClient(1234)).toEqual(humanClient(1234))
    expect(humanClient(1234).actor).toBe('human')
    expect(addresses.every((address) => /^198\.18\.\d{1,3}\.\d{1,3}$/.test(address))).toBe(true)
    expect(new Set(addresses).size).toBe(40_000)
  })
})
