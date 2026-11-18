import { describe, expect, it } from 'vitest'
import { isRedisDown } from '../src/redis/redis.module.ts'

const reply = (message: string) => Object.assign(new Error(message), { name: 'ReplyError' })

describe('a Redis that cannot serve right now', () => {
  it.each([
    ['still loading its data', reply('LOADING Redis is loading the dataset in memory')],
    ['a replica refusing writes', reply("READONLY You can't write against a read only replica.")],
    ['out of memory', reply('OOM command not allowed when used memory > maxmemory')],
    ['busy with a script', reply('BUSY Redis is busy running a script.')],
    ['a closed connection', new Error('Connection is closed.')],
    ['a client that refuses to queue while offline', new Error("Stream isn't writeable and enableOfflineQueue options is false")],
    ['a command that timed out', new Error('Command timed out')],
    ['a client out of retries', Object.assign(new Error('Reached the max retries per request limit'), { name: 'MaxRetriesPerRequestError' })],
  ])('is %s', (_, error) => {
    expect(isRedisDown(error)).toBe(true)
  })

  it("isn't a reply that says the request was wrong, which no retry fixes", () => {
    expect(isRedisDown(reply('ERR unknown command'))).toBe(false)
    expect(isRedisDown(reply('WRONGTYPE Operation against a key holding the wrong kind of value'))).toBe(false)
    expect(isRedisDown(new Error('LOADING but not from Redis'))).toBe(false)
  })
})
