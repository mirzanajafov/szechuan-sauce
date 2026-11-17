import type { Redis, Result } from 'ioredis'

type StatusReply = ['too_early', number] | ['waiting', number, number]

declare module 'ioredis' {
  interface RedisCommander<Context> {
    joinLine(line: string, key: string, accountId: string): Result<string, Context>
    lineStatus(line: string, polled: string, key: string, accountId: string, nowMs: string, ratePerSecond: string): Result<StatusReply, Context>
  }
}

export function lineKeys(dropId: number) {
  const drop = `drop:${String(dropId)}`
  return { line: `${drop}:line`, polled: `${drop}:polled` }
}

const joinLine = `
redis.call('ZADD', KEYS[1], 'NX', ARGV[1], ARGV[2])
return redis.call('ZSCORE', KEYS[1], ARGV[2])
`

const lineStatus = `
redis.call('ZADD', KEYS[1], 'NX', ARGV[1], ARGV[2])
local now = tonumber(ARGV[3])
local due = tonumber(redis.call('HGET', KEYS[2], ARGV[2]))
if due and now < due then
  return {'too_early', due - now}
end
local key = redis.call('ZSCORE', KEYS[1], ARGV[2])
local ahead = redis.call('ZCOUNT', KEYS[1], '-inf', '(' .. key)
local retryMs = math.floor((ahead + 1) / tonumber(ARGV[4]) / 2 * 1000)
retryMs = math.max(1000, math.min(30000, retryMs))
redis.call('HSET', KEYS[2], ARGV[2], now + retryMs)
return {'waiting', ahead, retryMs}
`

export function defineLineScripts(redis: Redis): void {
  redis.defineCommand('joinLine', { numberOfKeys: 1, lua: joinLine })
  redis.defineCommand('lineStatus', { numberOfKeys: 2, lua: lineStatus })
}
