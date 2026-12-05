import type { Redis, Result } from 'ioredis'
import { luaNowMs } from '../redis/lua-clock.ts'
import { byArrival } from './order-keys.ts'

type StatusReply =
  ['admitted', number] | ['lapsed'] | ['sold_out'] | ['sold_out_for_now', number, number] | ['ended'] | ['too_early', number] | ['waiting', number, number]
type AdmitReply = ['wiped'] | ['admitted', number, string | null]

declare module 'ioredis' {
  interface RedisCommander<Context> {
    joinLine(
      line: string,
      cursor: string,
      stragglers: string,
      cap: string,
      arrivals: string,
      key: string,
      accountId: string,
      expireAtMs: string,
      most: string,
    ): Result<string | null, Context>
    lineStatus(
      line: string,
      polled: string,
      outstanding: string,
      cursor: string,
      stragglers: string,
      supply: string,
      key: string,
      accountId: string,
      ratePerSecond: string,
      expireAtMs: string,
      soldOutPollMs: string,
      drawnSoldOutPollMs: string,
      countedAfterExpiryMs: string,
    ): Result<StatusReply, Context>
    countOutstanding(outstanding: string, graceMs: string): Result<number, Context>
    lineCounts(line: string, cursor: string, stragglers: string): Result<[number, number], Context>
    recordSupply(supply: string, unheld: string, liveHolds: string, ended: string, expireAtMs: string): Result<number, Context>
    admitNext(
      outstanding: string,
      stragglers: string,
      line: string,
      cursor: string,
      admitForMs: string,
      tokens: string,
      available: string,
      countedBefore: string,
      expireAtMs: string,
      savedCursor: string,
    ): Result<AdmitReply, Context>
  }
}

export const roomKeysOutliveTheDropMs = 10 * 60 * 1000

export const expireAtOf = (drop: { endsAt: Date }) => String(drop.endsAt.getTime() + roomKeysOutliveTheDropMs)

export function roomKeys(dropId: number) {
  const drop = `drop:${String(dropId)}`
  return {
    line: `${drop}:line`,
    polled: `${drop}:polled`,
    outstanding: `${drop}:outstanding`,
    cursor: `${drop}:cursor`,
    stragglers: `${drop}:stragglers`,
    supply: `${drop}:supply`,
    arrivals: `${drop}:arrivals`,
  }
}

const linePlaces = `
local function sortsAtOrBefore(member, other)
  for i = 1, math.min(#member, #other) do
    local mine, theirs = string.byte(member, i), string.byte(other, i)
    if mine ~= theirs then
      return mine < theirs
    end
  end
  return #member <= #other
end

local function cursorOf(key)
  local at = redis.call('HMGET', key, 'score', 'member')
  if not at[1] then
    return nil
  end
  return { score = at[1], member = at[2] or '' }
end

local function atOrBefore(cursor, score, member)
  if not cursor then
    return false
  end
  local mine, theirs = tonumber(score), tonumber(cursor.score)
  if mine ~= theirs then
    return mine < theirs
  end
  return sortsAtOrBefore(member, cursor.member)
end

local function passed(line, cursor)
  if not cursor then
    return 0
  end
  local count = redis.call('ZCOUNT', line, '-inf', '(' .. cursor.score)
  for _, member in ipairs(redis.call('ZRANGEBYSCORE', line, cursor.score, cursor.score)) do
    if sortsAtOrBefore(member, cursor.member) then
      count = count + 1
    end
  end
  return count
end

local function enterTheLine(line, cursorKey, stragglers, score, member, expireAtMs)
  if redis.call('ZADD', line, 'NX', score, member) == 1 and atOrBefore(cursorOf(cursorKey), score, member) then
    redis.call('ZADD', stragglers, score, member)
    redis.call('PEXPIREAT', stragglers, expireAtMs)
  end
  redis.call('PEXPIREAT', line, expireAtMs)
end
`

const joinLine = `${linePlaces}
local arrivalRanks = 4294967296
local kept = redis.call('ZSCORE', KEYS[1], ARGV[2])
if kept then return kept end
local most = tonumber(ARGV[4])
if most > 0 then
  if tonumber(redis.call('GET', KEYS[4]) or '0') >= most then return false end
  redis.call('INCR', KEYS[4])
  redis.call('PEXPIREAT', KEYS[4], ARGV[3])
end
local score = ARGV[1]
if score == '${byArrival}' then
  score = redis.call('INCR', KEYS[5]) / arrivalRanks
  redis.call('PEXPIREAT', KEYS[5], ARGV[3])
end
enterTheLine(KEYS[1], KEYS[2], KEYS[3], score, ARGV[2], ARGV[3])
return redis.call('ZSCORE', KEYS[1], ARGV[2])
`

const lineStatus = `${luaNowMs}${linePlaces}
local shortestPollMs = 1000
local earlyPollForgivenMs = 100
enterTheLine(KEYS[1], KEYS[4], KEYS[5], ARGV[1], ARGV[2], ARGV[4])
local now = nowMs()
local admittedUntil = tonumber(redis.call('ZSCORE', KEYS[3], ARGV[2]))
local admitted = admittedUntil and admittedUntil > now
local cursor = cursorOf(KEYS[4])
local straggling = redis.call('ZSCORE', KEYS[5], ARGV[2])
if not admitted and not straggling and atOrBefore(cursor, redis.call('ZSCORE', KEYS[1], ARGV[2]), ARGV[2]) then
  return {'lapsed'}
end
local due = tonumber(redis.call('HGET', KEYS[2], ARGV[2]))
if due and now < due - earlyPollForgivenMs then
  return {'too_early', due - now}
end
if admitted then
  redis.call('HSET', KEYS[2], ARGV[2], now + shortestPollMs)
  redis.call('PEXPIREAT', KEYS[2], ARGV[4])
  return {'admitted', admittedUntil}
end
local ahead
if straggling then
  ahead = redis.call('ZRANK', KEYS[5], ARGV[2])
else
  ahead = redis.call('ZCARD', KEYS[5]) + redis.call('ZRANK', KEYS[1], ARGV[2]) - passed(KEYS[1], cursor)
end
local supply = redis.call('HMGET', KEYS[6], 'unheld', 'live', 'ended')
local soldOut = tonumber(supply[1]) == 0
if supply[3] == '1' then
  if soldOut then return {'sold_out'} end
  return {'ended'}
end
local retryMs = math.floor((ahead + 1) / tonumber(ARGV[3]) / 2 * 1000)
retryMs = math.max(shortestPollMs, math.min(30000, retryMs))
local forNow = soldOut and ahead >= tonumber(supply[2])
if forNow then
  local reach = tonumber(supply[2]) + redis.call('ZCOUNT', KEYS[3], now - tonumber(ARGV[7]), '+inf')
  retryMs = math.max(retryMs, tonumber(ahead > reach and ARGV[6] or ARGV[5]))
end
redis.call('HSET', KEYS[2], ARGV[2], now + retryMs)
redis.call('PEXPIREAT', KEYS[2], ARGV[4])
if forNow then
  return {'sold_out_for_now', ahead, retryMs}
end
return {'waiting', ahead, retryMs}
`

const lineCounts = `${linePlaces}
local joined = redis.call('ZCARD', KEYS[1])
local waiting = redis.call('ZCARD', KEYS[3]) + joined - passed(KEYS[1], cursorOf(KEYS[2]))
return { waiting, joined - waiting }
`

const countOutstanding = `${luaNowMs}
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', nowMs() - tonumber(ARGV[1]))
return redis.call('ZCARD', KEYS[1])
`

const recordSupply = `
local recorded = redis.call('HMGET', KEYS[1], 'unheld', 'live', 'ended')
if recorded[1] == ARGV[1] and recorded[2] == ARGV[2] and recorded[3] == ARGV[3] then
  return 0
end
redis.call('HSET', KEYS[1], 'unheld', ARGV[1], 'live', ARGV[2], 'ended', ARGV[3])
redis.call('PEXPIREAT', KEYS[1], ARGV[4])
return 1
`

const admitNext = `${luaNowMs}${linePlaces}
if ARGV[6] ~= '' and redis.call('EXISTS', KEYS[4]) == 0 then
  return {'wiped'}
end
local expiry = nowMs() + tonumber(ARGV[1])
local counted = math.max(tonumber(ARGV[4]), redis.call('ZCARD', KEYS[1]))
local budget = math.min(tonumber(ARGV[2]), tonumber(ARGV[3]) - counted)
local admitted = 0
if budget > 0 then
  for _, account in ipairs(redis.call('ZRANGE', KEYS[2], 0, budget - 1)) do
    redis.call('ZADD', KEYS[1], expiry, account)
    redis.call('ZREM', KEYS[2], account)
    admitted = admitted + 1
  end
end
local cursor = cursorOf(KEYS[4])
if budget - admitted > 0 then
  local from = passed(KEYS[3], cursor)
  local nextUp = redis.call('ZRANGE', KEYS[3], from, from + budget - admitted - 1, 'WITHSCORES')
  for i = 1, #nextUp, 2 do
    redis.call('ZADD', KEYS[1], expiry, nextUp[i])
    admitted = admitted + 1
  end
  if #nextUp > 0 then
    cursor = { score = nextUp[#nextUp], member = nextUp[#nextUp - 1] }
    redis.call('HSET', KEYS[4], 'score', cursor.score, 'member', cursor.member)
    redis.call('PEXPIREAT', KEYS[4], ARGV[5])
  end
end
if admitted > 0 then
  redis.call('PEXPIREAT', KEYS[1], ARGV[5])
end
return {'admitted', admitted, cursor and cursor.score or false}
`

export function defineRoomScripts(redis: Redis): void {
  redis.defineCommand('joinLine', { numberOfKeys: 5, lua: joinLine })
  redis.defineCommand('lineStatus', { numberOfKeys: 6, lua: lineStatus })
  redis.defineCommand('countOutstanding', { numberOfKeys: 1, lua: countOutstanding })
  redis.defineCommand('lineCounts', { numberOfKeys: 3, lua: lineCounts })
  redis.defineCommand('recordSupply', { numberOfKeys: 1, lua: recordSupply })
  redis.defineCommand('admitNext', { numberOfKeys: 4, lua: admitNext })
}
