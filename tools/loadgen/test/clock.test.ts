import { setImmediate } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { now, sleepUntil } from '../src/clock.ts'

function busyFor(ms: number): void {
  const until = now() + ms
  while (now() < until);
}

describe('the generator clock', () => {
  it('never wakes before the scheduled time, even when a busy loop has left the timers with a stale clock', async () => {
    const early: number[] = []
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await setImmediate()
      busyFor(5)
      const at = now() + 3
      await sleepUntil(at)
      if (now() < at) early.push(at - now())
    }

    expect(early).toEqual([])
  })
})
