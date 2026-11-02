import { redisKeysOf } from '@szechuan/invariants'
import { describe, expect, it } from 'vitest'
import { slotKeys } from '../src/slots/drop-slots.ts'

describe("a redis drop's keys", () => {
  it('are the ones the checker samples and the lab waits on', () => {
    const { ready, free, pending } = slotKeys(7)

    expect(redisKeysOf(7)).toEqual({ ready, free, pending })
  })
})
