import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common'
import type { RateLimited } from '@szechuan/contracts'
import type { Redis, Result } from 'ioredis'
import { messageOf } from '../periodic.ts'

export const LIMITS_ON = Symbol('LIMITS_ON')
export const LIMITS_REDIS = Symbol('LIMITS_REDIS')

const joinsPerAddressPerDrop = 3

interface Limit {
  scope: string
  most: number
  windowMs: number
}

const newAccountsPerAddress: Limit = { scope: 'accounts', most: 3, windowMs: 3_600_000 }
const joinsPerAccount: Limit = { scope: 'joins', most: 5, windowMs: 60_000 }
const challengesPerAccount: Limit = { scope: 'challenges', most: 5, windowMs: 60_000 }
const challengesPerAddress: Limit = { scope: 'challenges', most: 20, windowMs: 60_000 }
const purchasesPerAccount: Limit = { scope: 'purchases', most: 5, windowMs: 1000 }
const purchasesPerAddress: Limit = { scope: 'purchases', most: 20, windowMs: 1000 }
const demoAttemptsPerAddress: Limit = { scope: 'demo-attempts', most: 10, windowMs: 60_000 }
const demoStartsPerAddress: Limit = { scope: 'demo-starts', most: 1, windowMs: 1_800_000 }

declare module 'ioredis' {
  interface RedisCommander<Context> {
    countInWindows(...keysAndWindows: string[]): Result<[number, number][], Context>
  }
}

const countInWindows = `
local counts = {}
for index, key in ipairs(KEYS) do
  local count = redis.call('INCR', key)
  if count == 1 then redis.call('PEXPIRE', key, ARGV[index]) end
  counts[index] = { count, redis.call('PTTL', key) }
end
return counts
`

export function joinCapKey(dropId: number, subject: string): string {
  return `rl:join-cap:${subject}:${String(dropId)}`
}

interface UncheckedPurchases {
  failure: string
  passed: number
}

@Injectable()
export class RateLimits implements OnApplicationShutdown {
  private readonly logger = new Logger(RateLimits.name)
  private unchecked: UncheckedPurchases | undefined

  constructor(
    @Inject(LIMITS_REDIS) private readonly redis: Redis,
    @Inject(LIMITS_ON) private readonly on: boolean,
  ) {
    redis.defineCommand('countInWindows', { lua: countInWindows })
  }

  get joinCap(): number {
    return this.on ? joinsPerAddressPerDrop : 0
  }

  newAccount(address: string): Promise<RateLimited | undefined> {
    return this.counted([[newAccountsPerAddress, address]])
  }

  challenge(accountId: string, address: string): Promise<RateLimited | undefined> {
    return this.counted([
      [challengesPerAccount, `account:${accountId}`],
      [challengesPerAddress, `address:${address}`],
    ])
  }

  join(accountId: string): Promise<RateLimited | undefined> {
    return this.counted([[joinsPerAccount, accountId]])
  }

  demoAttempt(address: string): Promise<RateLimited | undefined> {
    return this.counted([[demoAttemptsPerAddress, address]])
  }

  demoStart(address: string): Promise<RateLimited | undefined> {
    return this.counted([[demoStartsPerAddress, address]])
  }

  async purchase(accountId: string, address: string): Promise<RateLimited | undefined> {
    try {
      const limited = await this.counted([
        [purchasesPerAccount, `account:${accountId}`],
        [purchasesPerAddress, `address:${address}`],
      ])
      this.checkedAgain()
      return limited
    } catch (error) {
      this.passedUnchecked(messageOf(error))
      return undefined
    }
  }

  onApplicationShutdown(): void {
    if (this.unchecked) this.logger.warn(`${this.uncheckedSoFar(this.unchecked)}, and still unchecked at shutdown`)
  }

  private passedUnchecked(failure: string): void {
    if (this.unchecked?.failure !== failure) {
      if (this.unchecked) this.logger.warn(this.uncheckedSoFar(this.unchecked))
      this.logger.warn(`the purchase limits failed open, so purchases go through unchecked: ${failure}`)
      this.unchecked = { failure, passed: 0 }
    }
    this.unchecked.passed += 1
  }

  private checkedAgain(): void {
    if (!this.unchecked) return
    this.logger.log(`the purchase limits work again, ${this.uncheckedSoFar(this.unchecked)}`)
    this.unchecked = undefined
  }

  private uncheckedSoFar({ failure, passed }: UncheckedPurchases): string {
    return `unchecked purchases: ${String(passed)} (${failure})`
  }

  private async counted(subjects: readonly [Limit, string][]): Promise<RateLimited | undefined> {
    if (!this.on) return undefined
    const keys = subjects.map(([{ scope, windowMs }, subject]) => `rl:${scope}:${subject}:${String(windowMs)}`)
    const windows = subjects.map(([{ windowMs }]) => String(windowMs))
    const counts = await this.redis.countInWindows(String(keys.length), ...keys, ...windows)
    const leftMs = subjects.flatMap(([{ most }], index) => {
      const [count = 0, msLeft = 0] = counts[index] ?? []
      return count > most ? [msLeft] : []
    })
    return leftMs.length > 0 ? { outcome: 'rate_limited', retryAfterMs: Math.max(...leftMs) } : undefined
  }
}
