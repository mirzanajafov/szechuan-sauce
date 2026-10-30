import { connect, createServer } from 'node:net'
import { describe, expect, it } from 'vitest'
import { lockOn } from '../src/lock.ts'

async function aFreePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  if (typeof address !== 'object' || address === null) throw new Error('the probe got no port')
  return address.port
}

describe('the lab lock', () => {
  it('refuses to start a second command while the first one runs', async () => {
    const holding = lockOn(await aFreePort())
    const running = Promise.withResolvers<undefined>()
    const first = holding(() => running.promise)
    await expect(holding(() => Promise.resolve())).rejects.toThrow('taken, by another lab command')
    running.resolve(undefined)
    await first
  })

  it('lets the next command start once the work is done, whether it succeeded or not', async () => {
    const holding = lockOn(await aFreePort())
    await expect(holding(() => Promise.reject(new Error('failed')))).rejects.toThrow('failed')

    await expect(holding(() => Promise.resolve('ran'))).resolves.toBe('ran')
  })

  it('turns away anything that connects to it, so a stray connection never keeps a command from exiting', async () => {
    const port = await aFreePort()
    const closed = await lockOn(port)(
      () =>
        new Promise<boolean>((resolve) => {
          const stray = connect(port, '127.0.0.1')
          stray.on('error', () => undefined)
          stray.on('close', () => {
            resolve(true)
          })
        }),
    )

    expect(closed).toBe(true)
  })
})
