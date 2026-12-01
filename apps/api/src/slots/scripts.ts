import type { Redis, Result } from 'ioredis'
import { luaNowMs } from '../redis/lua-clock.ts'

type ClaimReply = ['not_loaded' | 'ended' | 'sold_out'] | ['claimed', string, number] | ['taken_over', string, number, number] | ['existing', string, number]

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
      ownedMs: string,
      leastLeftMs: string,
    ): Result<ClaimReply, Context>
    giveBackClaim(free: string, pending: string, claims: string, accountId: string, slot: string, stamp: string): Result<number, Context>
    returnPopped(free: string, pending: string, claims: string, accountId: string, slot: string, stamp: string): Result<number, Context>
    forgetClaim(claims: string, accountId: string, slot: string, stamp: string): Result<number, Context>
    pendingBefore(pending: string, graceMs: string): Result<[number, string[]], Context>
    settleOrphans(free: string, pending: string, threshold: string, ...slotsAndFreedom: string[]): Result<[number, number], Context>
    missingAmong(free: string, pending: string, ...slots: string[]): Result<string[], Context>
    missingBetween(free: string, pending: string, first: string, last: string): Result<string[], Context>
    returnLost(free: string, pending: string, ...slots: string[]): Result<number, Context>
    takeOutFree(free: string, ...slots: string[]): Result<string[], Context>
    unheldCount(free: string, pending: string): Result<number, Context>
    expireSlots(ready: string, free: string, claims: string, pending: string, ended: string, endsAtMs: string, keptMs: string): Result<number, Context>
  }
}

const claimEntries = `
local function readClaim(value)
  return string.match(value or '', '^(%d+) (%d+) (%S+)$')
end
local function claimValue(slot, stamp, key)
  return slot .. ' ' .. stamp .. ' ' .. key
end
local function pendingSince(pending, slot)
  return tonumber(redis.call('ZSCORE', pending, slot))
end
local function givenBack(free, pending, slot, stamp)
  if pendingSince(pending, slot) ~= tonumber(stamp) then
    return false
  end
  redis.call('SADD', free, slot)
  redis.call('ZREM', pending, slot)
  return true
end
local function keyOfPop(claims, accountId, slot, stamp)
  local named, namedStamp, key = readClaim(redis.call('HGET', claims, accountId))
  if named == slot and tonumber(namedStamp) == tonumber(stamp) then
    return key
  end
  return nil
end
`

export const claimSlot = `${luaNowMs}${claimEntries}
if redis.call('GET', KEYS[1]) ~= ARGV[2] then
  return {'not_loaded'}
end
local claimed, claimedStamp, claimedKey = readClaim(redis.call('HGET', KEYS[2], ARGV[1]))
if claimed then
  local claimedAt = tonumber(claimedStamp)
  local live = redis.call('SISMEMBER', KEYS[4], claimed) == 0 and pendingSince(KEYS[5], claimed) == claimedAt
  local left = claimedAt + tonumber(ARGV[4]) - nowMs()
  if claimedKey == ARGV[3] and live and left >= tonumber(ARGV[5]) then
    local taken = claimedAt + 1
    redis.call('ZADD', KEYS[5], taken, claimed)
    redis.call('HSET', KEYS[2], ARGV[1], claimValue(claimed, taken, claimedKey))
    return {'taken_over', claimed, taken, left}
  end
  return {'existing', claimed, claimedAt}
end
if redis.call('EXISTS', KEYS[3]) == 1 then
  return {'ended'}
end
local slot = redis.call('SPOP', KEYS[4])
if not slot then
  return {'sold_out'}
end
local stamp = nowMs()
redis.call('HSET', KEYS[2], ARGV[1], claimValue(slot, stamp, ARGV[3]))
redis.call('ZADD', KEYS[5], stamp, slot)
return {'claimed', slot, stamp}
`

const giveBackClaim = `${claimEntries}
if not givenBack(KEYS[1], KEYS[2], ARGV[2], ARGV[3]) then
  return 0
end
if keyOfPop(KEYS[3], ARGV[1], ARGV[2], ARGV[3]) then
  redis.call('HDEL', KEYS[3], ARGV[1])
end
return 1
`

const returnPopped = `${claimEntries}
if not givenBack(KEYS[1], KEYS[2], ARGV[2], ARGV[3]) then
  return 0
end
local key = keyOfPop(KEYS[3], ARGV[1], ARGV[2], ARGV[3])
if key then
  redis.call('HSET', KEYS[3], ARGV[1], claimValue(ARGV[2], 0, key))
end
return 1
`

const forgetClaim = `${claimEntries}
local slot, stamp = readClaim(redis.call('HGET', KEYS[1], ARGV[1]))
if slot ~= ARGV[2] or tonumber(stamp) ~= tonumber(ARGV[3]) then
  return 0
end
return redis.call('HDEL', KEYS[1], ARGV[1])
`

const pendingBefore = `${luaNowMs}
local threshold = nowMs() - tonumber(ARGV[1])
return {threshold, redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '(' .. threshold)}
`

const settleOrphans = `
local threshold = tonumber(ARGV[1])
local givenBack, foundHeld = 0, 0
for i = 2, #ARGV, 2 do
  local score = redis.call('ZSCORE', KEYS[2], ARGV[i])
  if score and tonumber(score) < threshold then
    if ARGV[i + 1] == 'free' then
      redis.call('SADD', KEYS[1], ARGV[i])
      givenBack = givenBack + 1
    else
      foundHeld = foundHeld + 1
    end
    redis.call('ZREM', KEYS[2], ARGV[i])
  end
end
return {givenBack, foundHeld}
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

const unheldCount = `
return redis.call('SCARD', KEYS[1]) + redis.call('ZCARD', KEYS[2])
`

const expireSlots = `${luaNowMs}
local at = math.max(tonumber(ARGV[1]), nowMs()) + tonumber(ARGV[2])
for i = 1, #KEYS do
  redis.call('PEXPIREAT', KEYS[i], at)
end
return at
`

export function defineSlotScripts(redis: Redis): void {
  redis.defineCommand('claimSlot', { numberOfKeys: 5, lua: claimSlot })
  redis.defineCommand('giveBackClaim', { numberOfKeys: 3, lua: giveBackClaim })
  redis.defineCommand('returnPopped', { numberOfKeys: 3, lua: returnPopped })
  redis.defineCommand('forgetClaim', { numberOfKeys: 1, lua: forgetClaim })
  redis.defineCommand('pendingBefore', { numberOfKeys: 1, lua: pendingBefore })
  redis.defineCommand('settleOrphans', { numberOfKeys: 2, lua: settleOrphans })
  redis.defineCommand('missingAmong', { numberOfKeys: 2, lua: missingAmong })
  redis.defineCommand('missingBetween', { numberOfKeys: 2, lua: missingBetween })
  redis.defineCommand('returnLost', { numberOfKeys: 2, lua: returnLost })
  redis.defineCommand('takeOutFree', { numberOfKeys: 1, lua: takeOutFree })
  redis.defineCommand('unheldCount', { numberOfKeys: 2, lua: unheldCount })
  redis.defineCommand('expireSlots', { numberOfKeys: 5, lua: expireSlots })
}
