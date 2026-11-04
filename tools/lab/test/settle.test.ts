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

  it('tells every cleanup what stopped the run, and nothing when it finished', async () => {
    const told: (string | undefined)[] = []
    const tell = (stoppedBy: string | undefined) => {
      told.push(stoppedBy)
      return Promise.resolve()
    }

    await expect(cleaningUp(() => Promise.reject(new Error("the laptop isn't quiet")), [tell, tell])).rejects.toThrow("the laptop isn't quiet")
    await cleaningUp(() => Promise.resolve(7), [tell])

    expect(told).toEqual(["Error: the laptop isn't quiet", "Error: the laptop isn't quiet", undefined])
  })

  it('tells them the cause of what stopped the run too, since the lab wraps its failures', async () => {
    const told: (string | undefined)[] = []
    const tell = (stoppedBy: string | undefined) => {
      told.push(stoppedBy)
      return Promise.resolve()
    }
    const failure = new Error('the vm sampler failed', { cause: new Error('cat: /sys/fs/cgroup/docker/cpu.stat: No such file or directory') })

    await expect(cleaningUp(() => Promise.reject(failure), [tell])).rejects.toThrow('the vm sampler failed')

    expect(told).toEqual(['Error: the vm sampler failed, because Error: cat: /sys/fs/cgroup/docker/cpu.stat: No such file or directory'])
  })

  it('returns what the run returned when it and every cleanup succeed', async () => {
    await expect(cleaningUp(() => Promise.resolve(7), [() => Promise.resolve()])).resolves.toBe(7)
  })
})
