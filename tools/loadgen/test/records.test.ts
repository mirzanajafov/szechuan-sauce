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

describe("a shard's printed output", () => {
  it("reads back exactly as the generator recorded its requests and its balancer's counts, answered or not, a poll's request id included", async () => {
    const server = await startServer((_, response) => {
      reply(response, 409, { outcome: 'sold_out', final: true })
    })
    onTestFinished(() => server.close())
    const proxy = new ProxyLayer([server.origin, 'http://127.0.0.1:1'], 4)
    onTestFinished(() => proxy.close())
    const recorder = new Recorder(proxy)
    const exchange: Exchange = { method: 'POST', path: '/drops/1/purchase', headers: {} }
    await recorder.send(1, 'purchase', 'buyer-1-key-1', exchange, now())
    await recorder.send(2, 'purchase', 'buyer-2-key-1', exchange, now() - 20_000)
    await recorder.send(1, 'poll', null, { method: 'GET', path: '/purchase-requests/17', headers: {} }, now(), '17')

    const printed = JSON.stringify({ records: recorder.records, balancer: proxy.balancer })

    expect(parseShardOutput(printed)).toEqual({ records: recorder.records, balancer: proxy.balancer })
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
