import { describe, expect, it, onTestFinished } from 'vitest'
import { now } from '../src/clock.ts'
import { type Exchange, ProxyLayer } from '../src/proxy.ts'
import { parseRecords, Recorder, summarize } from '../src/records.ts'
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

describe('printed records', () => {
  it('read back exactly as the generator recorded them, answered or not', async () => {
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

    expect(parseRecords(JSON.stringify(recorder.records))).toEqual(recorder.records)
  })

  it('refuse a record with a field of the wrong kind', () => {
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

    expect(() => parseRecords(JSON.stringify([record]))).toThrow('record 0 is malformed')
  })
})
