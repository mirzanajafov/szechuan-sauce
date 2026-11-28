import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common'
import type { RateLimited } from '@szechuan/contracts'
import type { Redis, Result } from 'ioredis'
import { messageOf } from '../periodic.ts'

export const LIMITS_ON = Symbol('LIMITS_ON')
export const LIMITS_REDIS = Symbol('LIMITS_REDIS')

const joinsPerAddressPerDrop = 3
const forgetEndedWindowsEveryMs = 1000

interface Limit {
  scope: string
  most: number
  windowMs: number
}

type Subject = readonly [Limit, string]
type Counts = readonly (readonly [count: number, msLeft: number])[]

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

interface InstanceWindow {
  count: number
  endsAt: number
}

interface CountedAlone {
  failure: string
  purchases: number
}

@Injectable()
export class RateLimits implements OnApplicationShutdown {
  private readonly logger = new Logger(RateLimits.name)
  private readonly windowsOfThisInstance = new Map<string, InstanceWindow>()
  private windowsForgottenAt = 0
  private countedAlone: CountedAlone | undefined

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
    const subjects: readonly Subject[] = [
      [purchasesPerAccount, `account:${accountId}`],
      [purchasesPerAddress, `address:${address}`],
    ]
    try {
      const limited = await this.counted(subjects)
      this.countedInRedisAgain()
      return limited
    } catch (error) {
      this.countingAlone(messageOf(error))
      return limitedBy(subjects, this.countedByThisInstance(subjects))
    }
  }

  onApplicationShutdown(): void {
    if (this.countedAlone) this.logger.warn(`${aloneSoFar(this.countedAlone)}, and still counting alone at shutdown`)
  }

  private countingAlone(failure: string): void {
    if (this.countedAlone?.failure !== failure) {
      if (this.countedAlone) this.logger.warn(aloneSoFar(this.countedAlone))
      this.logger.warn(`the purchase limits fell back to this instance's own counts: ${failure}`)
      this.countedAlone = { failure, purchases: 0 }
    }
    this.countedAlone.purchases += 1
  }

  private countedInRedisAgain(): void {
    if (!this.countedAlone) return
    this.logger.log(`the purchase limits count in Redis again, ${aloneSoFar(this.countedAlone)}`)
    this.countedAlone = undefined
    this.windowsOfThisInstance.clear()
  }

  private countedByThisInstance(subjects: readonly Subject[]): Counts {
    const now = Date.now()
    this.forgetEndedWindows(now)
    return subjects.map((subject) => {
      const key = keyOf(subject)
      const open = this.windowsOfThisInstance.get(key)
      const current = open && open.endsAt > now ? open : { count: 0, endsAt: now + subject[0].windowMs }
      current.count += 1
      this.windowsOfThisInstance.set(key, current)
      return [current.count, current.endsAt - now] as const
    })
  }

  private forgetEndedWindows(now: number): void {
    if (now - this.windowsForgottenAt < forgetEndedWindowsEveryMs) return
    for (const [key, { endsAt }] of this.windowsOfThisInstance) if (endsAt <= now) this.windowsOfThisInstance.delete(key)
    this.windowsForgottenAt = now
  }

  private async counted(subjects: readonly Subject[]): Promise<RateLimited | undefined> {
    if (!this.on) return undefined
    const windows = subjects.map(([{ windowMs }]) => String(windowMs))
    return limitedBy(subjects, await this.redis.countInWindows(String(subjects.length), ...subjects.map(keyOf), ...windows))
  }
}

function keyOf([{ scope, windowMs }, subject]: Subject): string {
  return `rl:${scope}:${subject}:${String(windowMs)}`
}

function limitedBy(subjects: readonly Subject[], counts: Counts): RateLimited | undefined {
  const leftMs = subjects.flatMap(([{ most }], index) => {
    const [count = 0, msLeft = 0] = counts[index] ?? []
    return count > most ? [msLeft] : []
  })
  return leftMs.length > 0 ? { outcome: 'rate_limited', retryAfterMs: Math.max(...leftMs) } : undefined
}

function aloneSoFar({ failure, purchases }: CountedAlone): string {
  return `purchases counted by this instance alone: ${String(purchases)} (${failure})`
}
