import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it, onTestFinished } from 'vitest'
import { now } from '../src/clock.ts'
import { type Answered, type Exchange, ProxyLayer } from '../src/proxy.ts'
import { reply, startServer } from './server.ts'

const probe: Exchange = { method: 'GET', path: '/', headers: {} }
const ignoreLate = (): void => undefined

async function slowServer(delayMs: number) {
  const server = await startServer((_, response) => {
    setTimeout(() => {
      reply(response, 200, { ok: true })
    }, delayMs)
  })
  onTestFinished(() => server.close())
  return server
}

describe('the proxy layer', () => {
  it('keeps a request waiting in its queue while every connection is busy, and reports the wait', async () => {
    const server = await slowServer(200)
    const proxy = new ProxyLayer([server.origin], 1)
    onTestFinished(() => proxy.close())
    const sentAt = now()

    const [first, second] = await Promise.all([proxy.send(probe, sentAt + 5000, ignoreLate), proxy.send(probe, sentAt + 5000, ignoreLate)])

    expect(first.kind).toBe('answered')
    expect(second.kind).toBe('answered')
    if (second.kind !== 'answered') return
    expect(second.leftQueueAt - sentAt).toBeGreaterThanOrEqual(150)
  })

  it('drops a request whose buyer gave up while it was still queued, as a proxy drops one whose client left', async () => {
    const server = await slowServer(500)
    const proxy = new ProxyLayer([server.origin], 1)
    onTestFinished(() => proxy.close())
    const sentAt = now()

    const [, queued] = await Promise.all([proxy.send(probe, sentAt + 5000, ignoreLate), proxy.send(probe, sentAt + 100, ignoreLate)])

    expect(queued.kind).toBe('dropped')
  })

  it('lets a request already sent finish after its buyer gave up, and hands over its late answer', async () => {
    const server = await slowServer(300)
    const proxy = new ProxyLayer([server.origin], 4)
    onTestFinished(() => proxy.close())
    let late: Answered | undefined

    const delivery = await proxy.send(probe, now() + 50, (answer) => (late = answer))
    await sleep(500)

    expect(delivery.kind).toBe('timed_out')
    expect(late).toMatchObject({ kind: 'answered', status: 200, body: { ok: true } })
  })

  it('hands over a late answer before it closes, so nothing it was still waiting for goes unrecorded', async () => {
    const server = await slowServer(300)
    const proxy = new ProxyLayer([server.origin], 4)
    let late: Answered | undefined

    await proxy.send(probe, now() + 50, (answer) => (late = answer))
    await proxy.close()

    expect(late).toMatchObject({ kind: 'answered', status: 200 })
  })

  it.each([
    [
      'refuses connections',
      async () => {
        const closed = await startServer(() => undefined)
        await closed.close()
        return closed.origin
      },
    ],
    ['has left the network, so its name no longer resolves', () => Promise.resolve('http://gone.invalid:3150')],
  ])('tries the next instance when one %s', async (_, unreachable) => {
    const open = await slowServer(0)
    const proxy = new ProxyLayer([await unreachable(), open.origin], 4)
    onTestFinished(() => proxy.close())

    const delivery = await proxy.send(probe, now() + 5000, ignoreLate)

    expect(delivery).toMatchObject({ kind: 'answered', status: 200 })
  })

  it('answers a connection that breaks mid-request as failed, which the buyer treats as a 502', async () => {
    const server = await startServer((request) => {
      request.socket.destroy()
    })
    onTestFinished(() => server.close())
    const proxy = new ProxyLayer([server.origin], 4)
    onTestFinished(() => proxy.close())

    expect((await proxy.send(probe, now() + 5000, ignoreLate)).kind).toBe('failed')
  })
})
