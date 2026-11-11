import { redisKeysOf } from '@szechuan/invariants'
import { describe, expect, it } from 'vitest'
import { slotKeys } from '../src/slots/drop-slots.ts'

describe("a redis drop's keys", () => {
  it('are the ones the checker samples and the lab waits on and benchmarks', () => {
    expect(redisKeysOf(7)).toEqual(slotKeys(7))
  })
})
