import type { Redis, Result } from 'ioredis'

type ClaimReply = ['not_loaded' | 'ended' | 'sold_out'] | ['claimed' | 'existing', string]

declare module 'ioredis' {
  interface RedisCommander<Context> {
    claimSlot(
      ready: string,
      claims: string,
      ended: string,
      free: string,
      pending: string,
      accountId: string,
      stamp: string,
      idempotencyKey: string,
    ): Result<ClaimReply, Context>
    returnSlot(free: string, pending: string, slot: string): Result<number, Context>
    giveBackClaim(free: string, pending: string, claims: string, accountId: string, slot: string, idempotencyKey: string): Result<number, Context>
    forgetClaim(claims: string, accountId: string, slot: string): Result<number, Context>
    pendingBefore(pending: string, graceMs: string): Result<[number, string[]], Context>
    settleOrphans(free: string, pending: string, threshold: string, ...slotsAndFreedom: string[]): Result<number, Context>
    missingAmong(free: string, pending: string, ...slots: string[]): Result<string[], Context>
    missingBetween(free: string, pending: string, first: string, last: string): Result<string[], Context>
    returnLost(free: string, pending: string, ...slots: string[]): Result<number, Context>
    takeOutFree(free: string, ...slots: string[]): Result<string[], Context>
  }
}

const readClaim = `
local function readClaim(value)
  return string.match(value, '^(%d+) (%d+) ([01]) (%S+)$')
end
local function isLive(pending, slot, stamp)
  return tonumber(redis.call('ZSCORE', pending, slot)) == tonumber(stamp)
end
local function nowMs()
  local now = redis.call('TIME')
  return now[1] * 1000 + math.floor(now[2] / 1000)
end
`

const claimSlot = `${readClaim}
if redis.call('GET', KEYS[1]) ~= ARGV[2] then
  return {'not_loaded'}
end
local claimed = redis.call('HGET', KEYS[2], ARGV[1])
if claimed then
  local slot, stamp, _, key = readClaim(claimed)
  if key == ARGV[3] and isLive(KEYS[5], slot, stamp) then
    local restamped = nowMs()
    redis.call('ZADD', KEYS[5], restamped, slot)
    redis.call('HSET', KEYS[2], ARGV[1], slot .. ' ' .. restamped .. ' 1 ' .. key)
    return {'claimed', slot}
  end
  return {'existing', slot}
end
if redis.call('EXISTS', KEYS[3]) == 1 then
  return {'ended'}
end
local slot = redis.call('SPOP', KEYS[4])
if not slot then
  return {'sold_out'}
end
local stamp = nowMs()
redis.call('HSET', KEYS[2], ARGV[1], slot .. ' ' .. stamp .. ' 0 ' .. ARGV[3])
redis.call('ZADD', KEYS[5], stamp, slot)
return {'claimed', slot}
`

const giveBackClaim = `${readClaim}
local claimed = redis.call('HGET', KEYS[3], ARGV[1])
if not claimed then
  return 0
end
local slot, stamp, resumed, key = readClaim(claimed)
if slot ~= ARGV[2] or key ~= ARGV[3] or resumed ~= '0' or not isLive(KEYS[2], slot, stamp) then
  return 0
end
redis.call('SADD', KEYS[1], slot)
redis.call('ZREM', KEYS[2], slot)
return redis.call('HDEL', KEYS[3], ARGV[1])
`

const returnSlot = `
redis.call('SADD', KEYS[1], ARGV[1])
return redis.call('ZREM', KEYS[2], ARGV[1])
`

const forgetClaim = `${readClaim}
local claimed = redis.call('HGET', KEYS[1], ARGV[1])
if claimed and readClaim(claimed) == ARGV[2] then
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

const isMissing = `
local function missing(slot)
  return redis.call('SISMEMBER', KEYS[1], slot) == 0 and not redis.call('ZSCORE', KEYS[2], slot)
end
`

const missingAmong = `${isMissing}
local found = {}
for i = 1, #ARGV do
  if missing(ARGV[i]) then
    found[#found + 1] = ARGV[i]
  end
end
return found
`

const missingBetween = `${isMissing}
local found = {}
for slot = tonumber(ARGV[1]), tonumber(ARGV[2]) do
  local member = tostring(slot)
  if missing(member) then
    found[#found + 1] = member
  end
end
return found
`

const returnLost = `${isMissing}
local returned = 0
for i = 1, #ARGV do
  if missing(ARGV[i]) then
    redis.call('SADD', KEYS[1], ARGV[i])
    returned = returned + 1
  end
end
return returned
`

const takeOutFree = `
local taken = {}
for i = 1, #ARGV do
  if redis.call('SREM', KEYS[1], ARGV[i]) == 1 then
    taken[#taken + 1] = ARGV[i]
  end
end
return taken
`

export function defineSlotScripts(redis: Redis): void {
  redis.defineCommand('claimSlot', { numberOfKeys: 5, lua: claimSlot })
  redis.defineCommand('returnSlot', { numberOfKeys: 2, lua: returnSlot })
  redis.defineCommand('giveBackClaim', { numberOfKeys: 3, lua: giveBackClaim })
  redis.defineCommand('forgetClaim', { numberOfKeys: 1, lua: forgetClaim })
  redis.defineCommand('pendingBefore', { numberOfKeys: 1, lua: pendingBefore })
  redis.defineCommand('settleOrphans', { numberOfKeys: 2, lua: settleOrphans })
  redis.defineCommand('missingAmong', { numberOfKeys: 2, lua: missingAmong })
  redis.defineCommand('missingBetween', { numberOfKeys: 2, lua: missingBetween })
  redis.defineCommand('returnLost', { numberOfKeys: 2, lua: returnLost })
  redis.defineCommand('takeOutFree', { numberOfKeys: 1, lua: takeOutFree })
}
