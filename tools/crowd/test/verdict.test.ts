import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { verdictWithin } from '../src/verdict.ts'

describe("the crowd's verdict", () => {
  it("says checked, with the violations as the page shows them and whether the crowd's told answers were in it", async () => {
    const violations = [{ invariant: 'I1' as const, message: '1,001 units taken of 1,000 at the end', clockCauses: [] }]

    expect(await verdictWithin(() => Promise.resolve(violations), 'checked')).toEqual({
      state: 'checked',
      told: 'checked',
      violations: [{ invariant: 'I1', message: '1,001 units taken of 1,000 at the end' }],
    })
    expect(await verdictWithin(() => Promise.resolve([]), 'none sent')).toEqual({ state: 'checked', told: 'none sent', violations: [] })
  })

  it('says unchecked, with the budget, when the check runs past it', async () => {
    const verdict = await verdictWithin(() => sleep(200, []), 'checked', 20)

    expect(verdict).toEqual({ state: 'unchecked', reason: 'the check ran past its 0.02 s budget' })
  })

  it('lets a check that fails throw, so the crowd logs why and says unchecked', async () => {
    await expect(verdictWithin(() => Promise.reject(new Error('connection refused')), 'checked')).rejects.toThrow('connection refused')
  })
})
