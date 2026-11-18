import { describe, expect, it, onTestFinished } from 'vitest'
import { now } from '../src/clock.ts'
import { type Exchange, ProxyLayer } from '../src/proxy.ts'
import { parseShardOutput, Recorder, summarize } from '../src/records.ts'
import { reply, startServer } from './server.ts'

describe('latency summaries', () => {
  it('takes each percentile as the nearest rank of the sorted values, whatever order they came in', () => {
    const values = Array.from({ length: 1000 }, (_, index) => 1000 - index)

    expect(summarize(values)).toEqual({ count: 1000, p50: 500, p99: 990, p999: 999, max: 1000 })
  })

  it('reads a single value as every percentile and an empty run as zeros', () => {
    expect(summarize([7])).toEqual({ count: 1, p50: 7, p99: 7, p999: 7, max: 7 })
    expect(summarize([])).toEqual({ count: 0, p50: 0, p99: 0, p999: 0, max: 0 })
  })
})

describe("a request's client address", () => {
  it("goes out as the X-Forwarded-For entry the edge would append, after anything the client forged, and a read of the generator's own sends none", async () => {
    const heard: (string | undefined)[] = []
    const server = await startServer((request, response) => {
      const forwarded = request.headers['x-forwarded-for']
      heard.push(Array.isArray(forwarded) ? forwarded.join(', ') : forwarded)
      reply(response, 200, {})
    })
    onTestFinished(() => server.close())
    const proxy = new ProxyLayer([server.origin], 4)
    onTestFinished(() => proxy.close())
    const recorder = new Recorder(proxy)
    const exchange: Exchange = { method: 'GET', path: '/drops/1', headers: {} }

    await recorder.send({ buyer: 1, client: { actor: 'human', address: '198.18.4.2' } }, 'probe', null, exchange, now())
    await recorder.send(
      { buyer: 2, client: { actor: 'bypass', address: '198.19.0.7' } },
      'probe',
      null,
      { ...exchange, headers: { 'X-Forwarded-For': '6.6.6.6' } },
      now(),
    )
    await recorder.send({ buyer: -1, client: null }, 'probe', null, exchange, now())

    expect(heard).toEqual(['198.18.4.2', '6.6.6.6, 198.19.0.7', undefined])
  })
})

describe("a shard's printed output", () => {
  it("reads back exactly as the generator recorded its requests and its balancer's counts, answered or not, with who sent each, a poll's request id and the swarm's sign-ups", async () => {
    const server = await startServer((_, response) => {
      reply(response, 409, { outcome: 'sold_out', final: true })
    })
    onTestFinished(() => server.close())
    const proxy = new ProxyLayer([server.origin, 'http://127.0.0.1:1'], 4)
    onTestFinished(() => proxy.close())
    const recorder = new Recorder(proxy)
    const exchange: Exchange = { method: 'POST', path: '/drops/1/purchase', headers: {} }
    const human = { buyer: 1, client: { actor: 'human', address: '198.18.0.1' } } as const
    await recorder.send(human, 'purchase', 'buyer-1-key-1', exchange, now())
    await recorder.send({ buyer: 200_000, client: { actor: 'hammer', address: '198.19.0.1' } }, 'purchase', 'bot-key-1', exchange, now() - 20_000)
    await recorder.send(human, 'poll', null, { method: 'GET', path: '/purchase-requests/17', headers: {} }, now(), '17')
    await recorder.send({ buyer: -1, client: null }, 'probe', null, { method: 'GET', path: '/drops/1', headers: {} }, now())

    const signedUp = [{ buyer: 200_030, accountId: 'an account the swarm made' }]
    const printed = JSON.stringify({ records: recorder.records, balancer: proxy.balancer, signedUp })

    expect(parseShardOutput(printed)).toEqual({ records: recorder.records, balancer: proxy.balancer, signedUp })
    expect(() => parseShardOutput(JSON.stringify({ records: [], balancer: [] }))).toThrow('the generator printed no sign-ups')
  })

  it('refuses a record with a field of the wrong kind', () => {
    const record = {
      buyer: 1,
      type: 'purchase',
      key: null,
      scheduledAt: 1,
      sentAt: 1,
      leftQueueAt: null,
      endedAt: 2,
      delivery: 'lost',
      status: null,
      answer: null,
      late: null,
    }

    expect(() => parseShardOutput(JSON.stringify({ records: [record], balancer: [] }))).toThrow('record 0 is malformed')
  })

  it("refuses an output without the balancer's counts, or with counts of the wrong kind", () => {
    expect(() => parseShardOutput(JSON.stringify({ records: [] }))).toThrow("no balancer's counts")
    expect(() => parseShardOutput(JSON.stringify([]))).toThrow('the generator printed no records')
    expect(() =>
      parseShardOutput(JSON.stringify({ records: [], balancer: [{ origin: 'http://10.77.0.21:3150', failures: '1', checks: 0, markedOut: 0 }] })),
    ).toThrow("the balancer's counts are malformed")
  })
})
