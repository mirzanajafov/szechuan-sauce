import type { Redis, Result } from 'ioredis'

export type ClaimReply = ['not_loaded' | 'ended' | 'sold_out'] | ['claimed' | 'existing', string]

declare module 'ioredis' {
  interface RedisCommander<Context> {
    claimSlot(ready: string, claims: string, ended: string, free: string, pending: string, accountId: string, stamp: string): Result<ClaimReply, Context>
    returnSlot(free: string, pending: string, slot: string): Result<number, Context>
    forgetClaim(claims: string, accountId: string, slot: string): Result<number, Context>
    pendingBefore(pending: string, graceMs: string): Result<[number, string[]], Context>
    settleOrphans(free: string, pending: string, threshold: string, ...slotsAndFreedom: string[]): Result<number, Context>
    returnLost(free: string, pending: string, ...slots: string[]): Result<number, Context>
    compareSlots(free: string, pending: string, first: string, last: string, ...held: string[]): Result<number, Context>
  }
}

const claimSlot = `
if redis.call('GET', KEYS[1]) ~= ARGV[2] then
  return {'not_loaded'}
end
local claimed = redis.call('HGET', KEYS[2], ARGV[1])
if claimed then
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
return redis.call('ZREM', KEYS[2], ARGV[1])
`

const forgetClaim = `
if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
  return redis.call('HDEL', KEYS[1], ARGV[1])
end
return 0
`

const pendingBefore = `
local now = redis.call('TIME')
local threshold = now[1] * 1000 + math.floor(now[2] / 1000) - tonumber(ARGV[1])
return {threshold, redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '(' .. threshold)}
`

const settleOrphans = `
local threshold = tonumber(ARGV[1])
local settled = 0
for i = 2, #ARGV, 2 do
  local score = redis.call('ZSCORE', KEYS[2], ARGV[i])
  if score and tonumber(score) < threshold then
    if ARGV[i + 1] == 'free' then
      redis.call('SADD', KEYS[1], ARGV[i])
    end
    redis.call('ZREM', KEYS[2], ARGV[i])
    settled = settled + 1
  end
end
return settled
`

const returnLost = `
local returned = 0
for i = 1, #ARGV do
  if redis.call('SISMEMBER', KEYS[1], ARGV[i]) == 0 and not redis.call('ZSCORE', KEYS[2], ARGV[i]) then
    redis.call('SADD', KEYS[1], ARGV[i])
    returned = returned + 1
  end
end
return returned
`

const compareSlots = `
local held = {}
for i = 3, #ARGV do
  held[ARGV[i]] = true
end
local changes = 0
for slot = tonumber(ARGV[1]), tonumber(ARGV[2]) do
  local member = tostring(slot)
  local free = redis.call('SISMEMBER', KEYS[1], member) == 1
  if held[member] then
    if free then
      redis.call('SREM', KEYS[1], member)
      changes = changes + 1
    end
  elseif not free and not redis.call('ZSCORE', KEYS[2], member) then
    redis.call('SADD', KEYS[1], member)
    changes = changes + 1
  end
end
return changes
`

export function defineSlotScripts(redis: Redis): void {
  redis.defineCommand('claimSlot', { numberOfKeys: 5, lua: claimSlot })
  redis.defineCommand('returnSlot', { numberOfKeys: 2, lua: returnSlot })
  redis.defineCommand('forgetClaim', { numberOfKeys: 1, lua: forgetClaim })
  redis.defineCommand('pendingBefore', { numberOfKeys: 1, lua: pendingBefore })
  redis.defineCommand('settleOrphans', { numberOfKeys: 2, lua: settleOrphans })
  redis.defineCommand('returnLost', { numberOfKeys: 2, lua: returnLost })
  redis.defineCommand('compareSlots', { numberOfKeys: 2, lua: compareSlots })
}
