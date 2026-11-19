import { describe, expect, it } from 'vitest'
import { readCrowdConfig } from '../src/config.ts'

const secret = Buffer.alloc(32, 7).toString('base64')

const env = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  API_URLS: 'http://api-1:3150,http://api-2:3150',
  DATABASE_URL: 'postgresql://szechuan@postgres:5432/szechuan',
  REDIS_URL: 'redis://redis:6379',
  SESSION_KEYS: `k2:${secret},k1:${secret}`,
  ...overrides,
})

describe("the crowd's configuration", () => {
  it('reads every setting, signs with the first session key, and sizes the crowd as the demo does unless told otherwise', () => {
    expect(readCrowdConfig(env())).toEqual({
      apiUrls: ['http://api-1:3150', 'http://api-2:3150'],
      databaseUrl: 'postgresql://szechuan@postgres:5432/szechuan',
      redisUrl: 'redis://redis:6379',
      sessionKey: `k2:${secret}`,
      buyers: 10_000,
      windowMs: 30_000,
      earlyShare: 0.5,
    })
  })

  it.each([
    ['API_URLS', '', /API_URLS is required/],
    ['API_URLS', 'api-1:3150', /API_URLS must be a comma-separated list of http URLs/],
    ['SESSION_KEYS', 'k1', /SESSION_KEYS must start with an id:secret entry/],
    ['SESSION_KEYS', 'k1:c2hvcnQ=', /SESSION_KEYS must start with an id:secret entry whose secret is base64 of at least 32 bytes/],
    ['CROWD_BUYERS', '10001', /CROWD_BUYERS must be a whole number from 1 to 10000, not 10001/],
    ['CROWD_BUYERS', '2.5', /CROWD_BUYERS must be a whole number/],
    ['CROWD_WINDOW_MS', '120001', /CROWD_WINDOW_MS must be a whole number from 1 to 120000/],
    ['CROWD_EARLY_SHARE', '1', /CROWD_EARLY_SHARE must be a share from 0 up to but not including 1, not 1/],
  ])('refuses %s=%s by name', (name, value, error) => {
    expect(() => readCrowdConfig(env({ [name]: value }))).toThrow(error)
  })

  it('refuses a missing database, naming it', () => {
    expect(() => readCrowdConfig(env({ DATABASE_URL: '' }))).toThrow(/DATABASE_URL is required/)
  })
})
