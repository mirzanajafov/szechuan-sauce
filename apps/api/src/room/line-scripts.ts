import type { Redis, Result } from 'ioredis'
import { luaNowMs } from '../redis/lua-clock.ts'

type StatusReply = ['admitted', number] | ['lapsed'] | ['sold_out'] | ['too_early', number] | ['waiting', number, number]
type AdmitReply = ['wiped'] | ['admitted', number]

declare module 'ioredis' {
  interface RedisCommander<Context> {
    joinLine(line: string, cursor: string, stragglers: string, key: string, accountId: string, expireAtMs: string): Result<string, Context>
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
    ): Result<StatusReply, Context>
    admitNext(
      outstanding: string,
      stragglers: string,
      line: string,
      cursor: string,
      supply: string,
      nowMs: string,
      admitForMs: string,
      rateBudget: string,
      available: string,
      expireAtMs: string,
      liveHolds: string,
      savedCursor: string,
    ): Result<AdmitReply, Context>
  }
}

export const roomKeysOutliveTheDropMs = 10 * 60 * 1000

export function roomKeys(dropId: number) {
  const drop = `drop:${String(dropId)}`
  return {
    line: `${drop}:line`,
    polled: `${drop}:polled`,
    outstanding: `${drop}:outstanding`,
    cursor: `${drop}:cursor`,
    stragglers: `${drop}:stragglers`,
    supply: `${drop}:supply`,
  }
}

const joinLine = `
if redis.call('ZADD', KEYS[1], 'NX', ARGV[1], ARGV[2]) == 1 then
  local cursor = tonumber(redis.call('GET', KEYS[2]))
  if cursor and tonumber(ARGV[1]) <= cursor then
    redis.call('ZADD', KEYS[3], ARGV[1], ARGV[2])
    redis.call('PEXPIREAT', KEYS[3], ARGV[3])
  end
end
redis.call('PEXPIREAT', KEYS[1], ARGV[3])
return redis.call('ZSCORE', KEYS[1], ARGV[2])
`

const lineStatus = `${luaNowMs}
redis.call('ZADD', KEYS[1], 'NX', ARGV[1], ARGV[2])
redis.call('PEXPIREAT', KEYS[1], ARGV[4])
local now = nowMs()
local admittedUntil = tonumber(redis.call('ZSCORE', KEYS[3], ARGV[2]))
if admittedUntil and admittedUntil > now then
  return {'admitted', admittedUntil}
end
local key = redis.call('ZSCORE', KEYS[1], ARGV[2])
local cursor = redis.call('GET', KEYS[4])
local straggling = redis.call('ZSCORE', KEYS[5], ARGV[2])
if cursor and tonumber(key) <= tonumber(cursor) and not straggling then
  return {'lapsed'}
end
local ahead
if straggling then
  ahead = redis.call('ZCOUNT', KEYS[5], '-inf', '(' .. key)
else
  ahead = redis.call('ZCARD', KEYS[5]) + redis.call('ZCOUNT', KEYS[1], cursor and ('(' .. cursor) or '-inf', '(' .. key)
end
local supply = redis.call('HMGET', KEYS[6], 'available', 'live')
if tonumber(supply[1]) == 0 and ahead >= tonumber(supply[2]) then
  return {'sold_out'}
end
local due = tonumber(redis.call('HGET', KEYS[2], ARGV[2]))
if due and now < due then
  return {'too_early', due - now}
end
local retryMs = math.floor((ahead + 1) / tonumber(ARGV[3]) / 2 * 1000)
retryMs = math.max(1000, math.min(30000, retryMs))
redis.call('HSET', KEYS[2], ARGV[2], now + retryMs)
redis.call('PEXPIREAT', KEYS[2], ARGV[4])
return {'waiting', ahead, retryMs}
`

const admitNext = `
if ARGV[7] ~= '' and redis.call('EXISTS', KEYS[4]) == 0 then
  return {'wiped'}
end
redis.call('HSET', KEYS[5], 'available', ARGV[4], 'live', ARGV[6])
local now = tonumber(ARGV[1])
local expiry = now + tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local budget = math.min(tonumber(ARGV[3]), tonumber(ARGV[4]) - redis.call('ZCARD', KEYS[1]))
local admitted = 0
if budget > 0 then
  for _, account in ipairs(redis.call('ZRANGE', KEYS[2], 0, budget - 1)) do
    redis.call('ZADD', KEYS[1], expiry, account)
    redis.call('ZREM', KEYS[2], account)
    admitted = admitted + 1
  end
end
if budget - admitted > 0 then
  local cursor = redis.call('GET', KEYS[4])
  local nextUp = redis.call('ZRANGEBYSCORE', KEYS[3], cursor and ('(' .. cursor) or '-inf', '+inf', 'WITHSCORES', 'LIMIT', 0, budget - admitted)
  for i = 1, #nextUp, 2 do
    redis.call('ZADD', KEYS[1], expiry, nextUp[i])
    admitted = admitted + 1
  end
  if #nextUp > 0 then
    redis.call('SET', KEYS[4], nextUp[#nextUp])
  end
end
for i = 1, 5 do
  redis.call('PEXPIREAT', KEYS[i], ARGV[5])
end
return {'admitted', admitted}
`

export function defineRoomScripts(redis: Redis): void {
  redis.defineCommand('joinLine', { numberOfKeys: 3, lua: joinLine })
  redis.defineCommand('lineStatus', { numberOfKeys: 6, lua: lineStatus })
  redis.defineCommand('admitNext', { numberOfKeys: 5, lua: admitNext })
}
