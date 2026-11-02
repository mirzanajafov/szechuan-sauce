import { Injectable } from '@nestjs/common'
import { Redis, type Result } from 'ioredis'

export type Claim = { kind: 'not_loaded' } | { kind: 'sold_out'; final: boolean } | { kind: 'claimed' | 'existing'; slot: number }

type ClaimReply = ['not_loaded' | 'ended' | 'sold_out'] | ['claimed' | 'existing', string]

declare module 'ioredis' {
  interface RedisCommander<Context> {
    claimSlot(ready: string, claims: string, ended: string, free: string, pending: string, accountId: string, replacing: string): Result<ClaimReply, Context>
    returnSlot(free: string, pending: string, claims: string, slot: string, accountId: string): Result<null, Context>
  }
}

const claimSlot = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return {'not_loaded'}
end
local claimed = redis.call('HGET', KEYS[2], ARGV[1])
if claimed and claimed ~= ARGV[2] then
  return {'existing', claimed}
end
if redis.call('EXISTS', KEYS[3]) == 1 then
  return {'ended'}
end
local slot = redis.call('SPOP', KEYS[4])
if not slot then
  return {'sold_out'}
end
local now = redis.call('TIME')
redis.call('HSET', KEYS[2], ARGV[1], slot)
redis.call('ZADD', KEYS[5], now[1] * 1000 + math.floor(now[2] / 1000), slot)
return {'claimed', slot}
`

const returnSlot = `
redis.call('SADD', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
if redis.call('HGET', KEYS[3], ARGV[2]) == ARGV[1] then
  redis.call('HDEL', KEYS[3], ARGV[2])
end
`

export function slotKeys(dropId: number) {
  const drop = `drop:${String(dropId)}`
  return { ready: `${drop}:ready`, free: `${drop}:free`, claims: `${drop}:claims`, pending: `${drop}:pending`, ended: `${drop}:ended` }
}

@Injectable()
export class DropSlots {
  constructor(private readonly redis: Redis) {
    redis.defineCommand('claimSlot', { numberOfKeys: 5, lua: claimSlot })
    redis.defineCommand('returnSlot', { numberOfKeys: 3, lua: returnSlot })
  }

  async claim(dropId: number, accountId: string, replacing?: number): Promise<Claim> {
    const keys = slotKeys(dropId)
    const reply = await this.redis.claimSlot(
      keys.ready,
      keys.claims,
      keys.ended,
      keys.free,
      keys.pending,
      accountId,
      replacing === undefined ? '' : String(replacing),
    )
    switch (reply[0]) {
      case 'claimed':
      case 'existing':
        return { kind: reply[0], slot: Number(reply[1]) }
      case 'ended':
        return { kind: 'sold_out', final: true }
      case 'sold_out':
        return { kind: 'sold_out', final: false }
      case 'not_loaded':
        return { kind: 'not_loaded' }
    }
  }

  async settle(dropId: number, slot: number): Promise<void> {
    await this.redis.zrem(slotKeys(dropId).pending, slot)
  }

  async returnPopped(dropId: number, accountId: string, slot: number): Promise<void> {
    const keys = slotKeys(dropId)
    await this.redis.returnSlot(keys.free, keys.pending, keys.claims, String(slot), accountId)
  }

  async giveBack(dropId: number, slots: readonly number[]): Promise<void> {
    await this.redis.sadd(slotKeys(dropId).free, ...slots)
  }

  async markEnded(dropId: number): Promise<void> {
    await this.redis.set(slotKeys(dropId).ended, '1')
  }
}
