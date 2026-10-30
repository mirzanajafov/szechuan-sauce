import { describe, expect, it } from 'vitest'
import { holdingLab } from '../src/lock.ts'

describe('the lab lock', () => {
  it('refuses to start a second command while the first one runs', async () => {
    const running = Promise.withResolvers<undefined>()
    const first = holdingLab(() => running.promise)
    await expect(holdingLab(() => Promise.resolve())).rejects.toThrow('another lab command is running')
    running.resolve(undefined)
    await first
  })

  it('lets the next command start once the work is done, whether it succeeded or not', async () => {
    await expect(holdingLab(() => Promise.reject(new Error('failed')))).rejects.toThrow('failed')

    await expect(holdingLab(() => Promise.resolve('ran'))).resolves.toBe('ran')
  })
})
