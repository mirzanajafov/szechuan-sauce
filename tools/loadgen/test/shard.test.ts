import { describe, expect, it } from 'vitest'
import { shardOf } from '../src/arguments.ts'
import { owns } from '../src/shard.ts'

const usage = 'usage'

describe('shards of the generator', () => {
  it('deal every buyer to exactly one of them', () => {
    const shards = [0, 1, 2, 3].map((index) => shardOf(`${String(index)}/4`, usage))
    const owners = Array.from({ length: 1000 }, (_, buyer) => shards.filter((shard) => owns(shard, buyer)).length)

    expect(new Set(owners)).toEqual(new Set([1]))
  })

  it.each(['4/4', '-1/4', '1.5/4', '1', '', 'a/b', '/4', '1/0'])('refuse the shard "%s"', (value) => {
    expect(() => shardOf(value, usage)).toThrow(usage)
  })
})
