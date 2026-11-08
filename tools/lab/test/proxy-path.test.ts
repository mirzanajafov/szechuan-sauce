import { describe, expect, it } from 'vitest'
import { pathProblems, type ProxyPath } from '../src/proxy-path.ts'

const aPath = (overrides: Partial<ProxyPath> = {}): ProxyPath => ({
  proxy: '172.30.0.3',
  gateway: '172.30.0.1',
  inBurst: { '172.30.0.1': 2, '172.30.0.3': 40 },
  atLoadEnd: { '172.30.0.3': 12 },
  ...overrides,
})

describe("the path from a proxied run's system to Postgres", () => {
  it("accepts backends that came through the proxy, and the lab's own, which arrive from the network's gateway", () => {
    expect(pathProblems(aPath())).toEqual([])
  })

  it("refuses a backend that reached Postgres from any other address, such as an API's own", () => {
    expect(pathProblems(aPath({ inBurst: { '172.30.0.3': 40, '172.30.0.5': 3 } }))).toEqual([
      '3 backends of the run database came from 172.30.0.5 in the burst, neither through the proxy at 172.30.0.3 nor from the lab itself through 172.30.0.1',
    ])
  })

  it('refuses a read with no backend through the proxy, and a read that failed', () => {
    expect(pathProblems(aPath({ inBurst: 'could not be read: Error: timeout', atLoadEnd: { '172.30.0.1': 1 } }))).toEqual([
      "the run database's client addresses in the burst could not be read: Error: timeout",
      'no backend of the run database came through the proxy at 172.30.0.3 at the end of the load',
    ])
  })
})
