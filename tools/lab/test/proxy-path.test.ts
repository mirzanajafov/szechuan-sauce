import { describe, expect, it } from 'vitest'
import { pathProblems, type ProxyPath } from '../src/proxy-path.ts'

const aPath = (overrides: Partial<ProxyPath> = {}): ProxyPath => ({
  proxy: '172.30.0.3',
  inBurst: { '172.30.0.3': 40 },
  atLoadEnd: { '172.30.0.3': 12 },
  ...overrides,
})

describe("the path from a proxied run's system to Postgres", () => {
  it('accepts a run whose backends of the run database all came through the proxy', () => {
    expect(pathProblems(aPath())).toEqual([])
  })

  it("refuses a backend that reached Postgres from any other address, such as an API's own or the host's", () => {
    expect(pathProblems(aPath({ inBurst: { '172.30.0.1': 1, '172.30.0.3': 40, '172.30.0.5': 3 } }))).toEqual([
      '1 backends of the run database came from 172.30.0.1 in the burst, not through the proxy at 172.30.0.3',
      '3 backends of the run database came from 172.30.0.5 in the burst, not through the proxy at 172.30.0.3',
    ])
  })

  it('refuses a read with no backend through the proxy, and a read that failed', () => {
    expect(pathProblems(aPath({ inBurst: 'could not be read: Error: timeout', atLoadEnd: { '172.30.0.5': 1 } }))).toEqual([
      "the run database's client addresses in the burst could not be read: Error: timeout",
      '1 backends of the run database came from 172.30.0.5 at the end of the load, not through the proxy at 172.30.0.3',
      'no backend of the run database came through the proxy at 172.30.0.3 at the end of the load',
    ])
  })
})
