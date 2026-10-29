import { describe, expect, it } from 'vitest'
import { cleaningUp } from '../src/settle.ts'

describe('cleaning up after a run', () => {
  it('runs every cleanup even when one fails, and reports the run failure before the cleanup failure', async () => {
    const cleaned: string[] = []
    const cleanUp = (what: string) => () => {
      cleaned.push(what)
      return Promise.resolve()
    }

    const run = cleaningUp(() => Promise.reject(new Error('pgbench failed')), [() => Promise.reject(new Error('rmi failed')), cleanUp('containers')])

    await expect(run).rejects.toThrow(/pgbench failed[\s\S]*rmi failed/)
    expect(cleaned).toEqual(['containers'])
  })

  it('returns what the run returned when it and every cleanup succeed', async () => {
    await expect(cleaningUp(() => Promise.resolve(7), [() => Promise.resolve()])).resolves.toBe(7)
  })
})
