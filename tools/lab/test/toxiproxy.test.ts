import { describe, expect, it } from 'vitest'
import { createPostgresProxy, toxiproxyLink } from '../src/toxiproxy.ts'
import { aFakeToxiproxy } from './fake-toxiproxy.ts'

describe("the lab's line to Toxiproxy", () => {
  it('creates one proxy, postgres, listening on 5432 inside its container and forwarding to the given upstream', async () => {
    const { api, calls } = await aFakeToxiproxy()

    await createPostgresProxy(api, 'szechuan-lab-postgres:5432')

    expect(calls).toEqual(['POST /proxies {"name":"postgres","listen":"0.0.0.0:5432","upstream":"szechuan-lab-postgres:5432"}'])
  })

  it('adds 5 ms of latency with 1 ms of jitter both ways at once, with both requests out before Toxiproxy answers either, and restores the link by resetting Toxiproxy', async () => {
    const { api, calls } = await aFakeToxiproxy({}, { call: 'POST /proxies/postgres/toxics', count: 2 })
    const link = toxiproxyLink(api, 'postgresql://szechuan:szechuan@127.0.0.1:55432/postgres')

    await link.slow()
    await link.restore()

    expect(calls.slice(0, 2).sort()).toEqual([
      'POST /proxies/postgres/toxics {"name":"latency-downstream","type":"latency","stream":"downstream","toxicity":1,"attributes":{"latency":5,"jitter":1}}',
      'POST /proxies/postgres/toxics {"name":"latency-upstream","type":"latency","stream":"upstream","toxicity":1,"attributes":{"latency":5,"jitter":1}}',
    ])
    expect(calls.slice(2)).toEqual(['POST /reset'])
  })

  it('reads the toxics of the proxy by name, and refuses an answer that is no list', async () => {
    const listing = await aFakeToxiproxy({ 'GET /proxies/postgres/toxics': [200, '[{"name":"latency-upstream","type":"latency"}]'] })
    const odd = await aFakeToxiproxy({ 'GET /proxies/postgres/toxics': [200, '{"name":"latency-upstream"}'] })

    expect(await toxiproxyLink(listing.api, '').toxics()).toEqual(['latency-upstream'])
    await expect(toxiproxyLink(odd.api, '').toxics()).rejects.toThrow('Toxiproxy listed the toxics of postgres as {"name":"latency-upstream"}')
  })

  it('says what Toxiproxy answered when it refuses a call', async () => {
    const { api } = await aFakeToxiproxy({ 'POST /proxies': [409, '{"error":"proxy already exists","status":409}'] })

    await expect(createPostgresProxy(api, 'szechuan-lab-postgres:5432')).rejects.toThrow(
      'Toxiproxy answered POST /proxies with 409: {"error":"proxy already exists","status":409}',
    )
  })
})
