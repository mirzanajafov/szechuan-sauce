import { defaultDifficulty, hardestDifficulty } from '@szechuan/pow'
import { describe, expect, it } from 'vitest'
import { configWarnings, loadApiConfig, loadWorkerConfig } from '../src/config.ts'

const key = Buffer.alloc(32, 7).toString('base64')
const env = {
  DATABASE_URL: 'postgresql://localhost/szechuan',
  REDIS_URL: 'redis://localhost:6379',
  SESSION_KEYS: `k2:${key},k1:${key}`,
  TRUSTED_PROXIES: 'none',
}

describe('a port from the environment', () => {
  it.each([{}, { PORT: '' }])('falls back to the default when %o', (portEnv) => {
    expect(loadApiConfig({ ...env, ...portEnv }).port).toBe(3150)
  })

  it('reads a plain number', () => {
    expect(loadApiConfig({ ...env, PORT: '8080' }).port).toBe(8080)
  })

  it.each(['0', '65536', '80.5', 'http', '-1', '0x1F90', '1e3', '0b1010000', ' 8080 '])('rejects "%s"', (raw) => {
    expect(() => loadApiConfig({ ...env, PORT: raw })).toThrow(`PORT must be an integer between 1 and 65535, got "${raw}"`)
  })
})

describe('the API configuration', () => {
  it('gives the API 20 connections with a 2 s statement timeout, and signs with the first key', () => {
    const config = loadApiConfig(env)

    expect(config.database).toEqual({ url: env.DATABASE_URL, poolSize: 20, statementTimeoutMs: 2000 })
    expect(config.redisUrl).toBe(env.REDIS_URL)
    expect(config.sessionKeys.map((sessionKey) => sessionKey.id)).toEqual(['k2', 'k1'])
  })

  it.each(['DATABASE_URL', 'REDIS_URL', 'SESSION_KEYS'])('requires %s', (name) => {
    expect(() => loadApiConfig({ ...env, [name]: '' })).toThrow(`${name} is required`)
  })

  it('rejects session keys that repeat an id, since signing and checking would then use different secrets', () => {
    expect(() => loadApiConfig({ ...env, SESSION_KEYS: `k1:${key},k1:${Buffer.alloc(32, 8).toString('base64')}` })).toThrow(
      'SESSION_KEYS must not repeat a key id',
    )
  })

  it.each(['k1', `k1:${Buffer.alloc(16).toString('base64')}`, `K1:${key}`, `k1:${key}:extra`, `k1:${key.slice(0, 10)}!${key.slice(10)}`])(
    'rejects the session keys "%s" without echoing them',
    (keys) => {
      expect(() => loadApiConfig({ ...env, SESSION_KEYS: keys })).toThrow(/^SESSION_KEYS must be a comma-separated list/)
    },
  )
})

describe('the bot limits', () => {
  it('are on with only the variables a deploy has to set, so one that forgets LIMITS still runs protected', () => {
    expect(loadApiConfig(env).limits).toBe(true)
    expect(loadApiConfig({ ...env, LIMITS: '' }).limits).toBe(true)
    expect(loadApiConfig({ ...env, LIMITS: 'on' }).limits).toBe(true)
  })

  it('are off only when LIMITS says off, and anything else is refused', () => {
    expect(loadApiConfig({ ...env, LIMITS: 'off' }).limits).toBe(false)
    expect(() => loadApiConfig({ ...env, LIMITS: 'false' })).toThrow('LIMITS must be on or off, got "false"')
  })

  it("won't start with the limits on until TRUSTED_PROXIES says who is in front, since behind a proxy every client would share its address", () => {
    const unsaid = { DATABASE_URL: env.DATABASE_URL, REDIS_URL: env.REDIS_URL, SESSION_KEYS: env.SESSION_KEYS }

    expect(() => loadApiConfig(unsaid)).toThrow(/^with LIMITS on, TRUSTED_PROXIES must name the proxies in front of the API/)
    expect(loadApiConfig({ ...unsaid, LIMITS: 'off' }).trustedProxies).toEqual([])
  })
})

describe('the trusted proxies', () => {
  it("are nobody when TRUSTED_PROXIES is none, so every address is the socket's own", () => {
    expect(loadApiConfig(env).trustedProxies).toEqual([])
  })

  it('read a comma-separated list of IPv4 and IPv6 blocks', () => {
    expect(loadApiConfig({ ...env, TRUSTED_PROXIES: '10.77.0.0/24,172.30.0.0/16,fd00::/8' }).trustedProxies).toEqual([
      '10.77.0.0/24',
      '172.30.0.0/16',
      'fd00::/8',
    ])
  })

  it.each([
    ['0.0.0.0/0', '0.0.0.0/0'],
    ['::/0', '::/0'],
    ['10.77.0.0/24,0.0.0.0/0', '0.0.0.0/0'],
    ['fe80::1%eth-0/64', 'fe80::1%eth-0/64'],
  ])('refuse "%s", naming the entry the server\'s own proxy check would fail on at startup', (raw, entry) => {
    expect(() => loadApiConfig({ ...env, TRUSTED_PROXIES: raw })).toThrow(`TRUSTED_PROXIES has "${entry}", which the server's proxy check can't run with`)
  })

  it('accept a mapped IPv4 block, which the proxy check keeps as IPv6', () => {
    expect(loadApiConfig({ ...env, TRUSTED_PROXIES: '::ffff:10.0.0.0/104' }).trustedProxies).toEqual(['::ffff:10.0.0.0/104'])
  })

  it.each(['10.0.0.1', '10.0.0.0/33', 'fd00::/129', 'proxy/8', '10.0.0.0/8/1', '10.0.0.0/08x'])('refuse "%s"', (raw) => {
    expect(() => loadApiConfig({ ...env, TRUSTED_PROXIES: raw })).toThrow(
      `TRUSTED_PROXIES must be a comma-separated list of CIDR blocks such as 10.0.0.0/8, got "${raw}"`,
    )
  })
})

describe('the worker configuration', () => {
  it('gives the worker 8 connections with a 10 s statement timeout, a drop tick and a sweep of 200 ms each, a reconciler pass every second, and a queue tick of 10 ms with an idle batch every 200 ms', () => {
    const config = loadWorkerConfig({ DATABASE_URL: env.DATABASE_URL, REDIS_URL: env.REDIS_URL })

    expect(config.database).toEqual({ url: env.DATABASE_URL, poolSize: 8, statementTimeoutMs: 10_000 })
    expect(config).toMatchObject({ redisUrl: env.REDIS_URL, dropTickMs: 200, sweepTickMs: 200, reconcileTickMs: 1000, queueTickMs: 10, queueIdleMs: 200 })
  })
})

describe('the proof-of-work difficulty', () => {
  it("defaults to the pow package's, so the two agree until E5 sets it", () => {
    expect(loadApiConfig(env).powDifficulty).toBe(defaultDifficulty)
    expect(loadApiConfig({ ...env, POW_DIFFICULTY: '4' }).powDifficulty).toBe(4)
    expect(loadApiConfig({ ...env, POW_DIFFICULTY: String(hardestDifficulty) }).powDifficulty).toBe(hardestDifficulty)
    expect(() => loadApiConfig({ ...env, POW_DIFFICULTY: String(hardestDifficulty + 1) })).toThrow('between 0 and 28')
  })

  it.each(['29', '32', '18.5', '-1'])('rejects "%s", since past 28 bits a sub-puzzle can run out of 32-bit counters', (raw) => {
    expect(() => loadApiConfig({ ...env, POW_DIFFICULTY: raw })).toThrow(`POW_DIFFICULTY must be an integer between 0 and 28, got "${raw}"`)
  })

  it('is off at 0 only when LIMITS=off is said as well, so a deploy can never run without both by one missing variable', () => {
    expect(loadApiConfig({ ...env, POW_DIFFICULTY: '0', LIMITS: 'off' }).powDifficulty).toBe(0)
    expect(() => loadApiConfig({ ...env, POW_DIFFICULTY: '0' })).toThrow(
      'POW_DIFFICULTY=0 turns the proof of work off, which the API allows only when LIMITS=off is said as well',
    )
    expect(() => loadApiConfig({ ...env, POW_DIFFICULTY: '0', LIMITS: 'on' })).toThrow('POW_DIFFICULTY=0')
  })
})

describe('the order of the line before the start', () => {
  it('is the lottery unless LINE_ORDER says arrival, so a deploy that never sets it runs the lottery', () => {
    expect(loadApiConfig(env).lineOrder).toBe('lottery')
    expect(loadApiConfig({ ...env, LINE_ORDER: '' }).lineOrder).toBe('lottery')
    expect(loadApiConfig({ ...env, LINE_ORDER: 'lottery' }).lineOrder).toBe('lottery')
    expect(loadApiConfig({ ...env, LINE_ORDER: 'arrival' }).lineOrder).toBe('arrival')
  })

  it.each(['fifo', 'Arrival', 'random', ' lottery'])('refuses "%s"', (raw) => {
    expect(() => loadApiConfig({ ...env, LINE_ORDER: raw })).toThrow(`LINE_ORDER must be lottery or arrival, got "${raw}"`)
  })

  it('is refused in arrival order next to the demo, so the public site always runs the lottery', () => {
    const demo = { ...env, DEMO: 'on', DEMO_ADMISSION_RATE: '100' }
    expect(() => loadApiConfig({ ...demo, LINE_ORDER: 'arrival' })).toThrow('DEMO=on needs the lottery')
    expect(loadApiConfig({ ...demo, LINE_ORDER: 'lottery' }).lineOrder).toBe('lottery')
  })
})

describe("the event loop delay log, the lab's trace", () => {
  it('is off unless EVENT_LOOP_LOG says on', () => {
    expect(loadApiConfig(env).eventLoopLog).toBe(false)
    expect(loadApiConfig({ ...env, EVENT_LOOP_LOG: 'off' }).eventLoopLog).toBe(false)
    expect(loadApiConfig({ ...env, EVENT_LOOP_LOG: 'on' }).eventLoopLog).toBe(true)
    expect(() => loadApiConfig({ ...env, EVENT_LOOP_LOG: 'yes' })).toThrow('EVENT_LOOP_LOG must be on or off, got "yes"')
  })

  it('is refused next to the demo, so the public site never logs it', () => {
    expect(() => loadApiConfig({ ...env, DEMO: 'on', DEMO_ADMISSION_RATE: '100', EVENT_LOOP_LOG: 'on' })).toThrow('DEMO=on needs EVENT_LOOP_LOG off')
  })
})

describe('what the API warns about when it starts', () => {
  it('names each defense that is off, and nothing for a deploy with both on', () => {
    expect(configWarnings(loadApiConfig(env))).toEqual([])
    expect(configWarnings(loadApiConfig({ ...env, LIMITS: 'off' }))).toEqual(['the bot limits are off (LIMITS=off)'])
    expect(configWarnings(loadApiConfig({ ...env, LIMITS: 'off', POW_DIFFICULTY: '0' }))).toEqual([
      'the bot limits are off (LIMITS=off)',
      'the proof of work is off (POW_DIFFICULTY=0)',
    ])
  })

  it('names a line in arrival order, since only the lab measures it', () => {
    expect(configWarnings(loadApiConfig({ ...env, LINE_ORDER: 'arrival' }))).toEqual([
      'the line before the start is in arrival order, not a lottery (LINE_ORDER=arrival)',
    ])
  })

  it('names the event loop delay log, since only a traced lab run turns it on', () => {
    expect(configWarnings(loadApiConfig({ ...env, EVENT_LOOP_LOG: 'on' }))).toEqual(["the event loop's delay is logged every second (EVENT_LOOP_LOG=on)"])
  })
})

describe('the demo', () => {
  const worker = { DATABASE_URL: env.DATABASE_URL, REDIS_URL: env.REDIS_URL }

  it('is off in the API and the worker unless DEMO says on, so the lab and CI never load it', () => {
    expect(loadApiConfig(env).demo).toBeUndefined()
    expect(loadApiConfig({ ...env, DEMO: 'off', DEMO_ADMISSION_RATE: '400' }).demo).toBeUndefined()
    expect(loadWorkerConfig(worker).demo).toBeUndefined()
  })

  it("takes the room's admission rate from DEMO_ADMISSION_RATE, which it requires once the demo is on", () => {
    expect(loadApiConfig({ ...env, DEMO: 'on', DEMO_ADMISSION_RATE: '400' }).demo).toEqual({ admissionRate: 400 })
    expect(() => loadApiConfig({ ...env, DEMO: 'on' })).toThrow('DEMO_ADMISSION_RATE is required')
    expect(() => loadApiConfig({ ...env, DEMO: 'on', DEMO_ADMISSION_RATE: '0' })).toThrow('DEMO_ADMISSION_RATE must be an integer between 1 and 10000, got "0"')
  })

  it('refuses to run with the bot limits off, since one start per address is one of its bounds', () => {
    expect(() => loadApiConfig({ ...env, LIMITS: 'off', DEMO: 'on', DEMO_ADMISSION_RATE: '400' })).toThrow(/^DEMO=on needs LIMITS on/)
  })

  it('publishes the live state every 500 ms in the worker unless DEMO_TICK_MS says otherwise', () => {
    expect(loadWorkerConfig({ ...worker, DEMO: 'on' }).demo).toEqual({ tickMs: 500 })
    expect(loadWorkerConfig({ ...worker, DEMO: 'on', DEMO_TICK_MS: '250' }).demo).toEqual({ tickMs: 250 })
  })
})
