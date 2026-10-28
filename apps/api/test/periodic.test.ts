import { Logger } from '@nestjs/common'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Periodic } from '../src/periodic.ts'

describe('a periodic job', () => {
  it('logs a failure once while it repeats, again when it changes, and says when the work runs again', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    const notes = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const work = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockRejectedValueOnce(new Error('too many clients'))
      .mockResolvedValue(undefined)
    const periodic = new Periodic('DropJob', 'moving drops along', 60_000, work)

    for (let tick = 0; tick < 4; tick += 1) await periodic.step()

    expect(errors).toHaveBeenCalledTimes(2)
    expect(errors).toHaveBeenNthCalledWith(1, expect.stringContaining('connection refused'))
    expect(errors).toHaveBeenNthCalledWith(2, expect.stringContaining('too many clients'))
    expect(notes).toHaveBeenCalledExactlyOnceWith('moving drops along works again')
  })
})
