import { Inject, Injectable } from '@nestjs/common'
import type { RateLimited } from '@szechuan/contracts'
import { type Result, Redis } from 'ioredis'

export const LIMITS_ON = Symbol('LIMITS_ON')

const joinsPerAddressPerDrop = 3

interface Limit {
  scope: string
  most: number
  windowMs: number
}

const newAccountsPerAddress: Limit = { scope: 'accounts', most: 3, windowMs: 3_600_000 }
const joinsPerAccount: Limit = { scope: 'joins', most: 5, windowMs: 60_000 }
const purchasesPerAccount: Limit = { scope: 'purchases', most: 5, windowMs: 1000 }
const purchasesPerAddress: Limit = { scope: 'purchases', most: 20, windowMs: 1000 }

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

export function joinCapKey(dropId: number, address: string): string {
  return `rl:join-cap:${address}:${String(dropId)}`
}

@Injectable()
export class RateLimits {
  constructor(
    private readonly redis: Redis,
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

  join(accountId: string): Promise<RateLimited | undefined> {
    return this.counted([[joinsPerAccount, accountId]])
  }

  purchase(accountId: string, address: string): Promise<RateLimited | undefined> {
    return this.counted([
      [purchasesPerAccount, `account:${accountId}`],
      [purchasesPerAddress, `address:${address}`],
    ]).catch(() => undefined)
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
