import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { preimageBytes, seedOf, solve, startsWithZeroBits, subPuzzles, verify } from '../src/pow.ts'

const challenge = 'k1.eyJwdXJwb3NlIjoiY2hhbGxlbmdlIn0.signature'

const nodePreimageBytes = 37

function nodeHash(puzzle: number, counter: number): Buffer {
  const input = Buffer.alloc(nodePreimageBytes)
  createHash('sha256').update(challenge).digest().copy(input)
  input.writeUInt8(puzzle, 32)
  input.writeUInt32BE(counter, 33)
  return createHash('sha256').update(input).digest()
}

describe('a proof-of-work solution', () => {
  it('hashes the preimage Node builds independently, the seed, the sub-puzzle and a 32-bit counter, which is the length E5 times openssl on', () => {
    expect(preimageBytes).toBe(nodePreimageBytes)
  })

  it('solves every sub-puzzle with a counter whose hash, as Node computes it, starts with the zero bits asked for', () => {
    const { solution, hashes } = solve(challenge, 10)
    expect(solution).toHaveLength(subPuzzles)
    expect(hashes).toBe(solution.reduce((sum, counter) => sum + counter + 1, 0))
    for (const [puzzle, counter] of solution.entries()) {
      expect(startsWithZeroBits(nodeHash(puzzle, counter), 10)).toBe(true)
      for (let earlier = 0; earlier < counter; earlier += 1) expect(startsWithZeroBits(nodeHash(puzzle, earlier), 10)).toBe(false)
    }
    expect(seedOf(challenge)).toEqual(new Uint8Array(createHash('sha256').update(challenge).digest()))
  })

  it('is accepted for its own challenge and difficulty only', () => {
    const { solution } = solve(challenge, 8)
    expect(verify(challenge, 8, solution)).toBe(true)
    expect(verify(`${challenge}x`, 8, solution)).toBe(false)
    expect(verify(challenge, 16, solution)).toBe(false)
  })

  it('is refused with a wrong counter, the wrong count of counters, or a counter that is no 32-bit number', () => {
    const { solution } = solve(challenge, 8)
    const [first = 0, ...rest] = solution
    const wrongFirst = Array.from({ length: 300 }, (_, offset) => first + offset + 1).find((counter) => !startsWithZeroBits(nodeHash(0, counter), 8)) ?? -1
    expect(verify(challenge, 8, [wrongFirst, ...rest])).toBe(false)
    expect(verify(challenge, 8, solution.slice(1))).toBe(false)
    expect(verify(challenge, 8, [...solution, 0])).toBe(false)
    expect(verify(challenge, 8, [first + 2 ** 32, ...rest])).toBe(false)
    expect(verify(challenge, 8, [-1, ...rest])).toBe(false)
    expect(verify(challenge, 8, [String(first), ...rest])).toBe(false)
    expect(verify(challenge, 8, [first + 0.5, ...rest])).toBe(false)
  })
})

describe('the leading zero bits of a hash', () => {
  it('counts bits from the first byte, across byte boundaries', () => {
    expect(startsWithZeroBits(Uint8Array.of(0x00, 0x00, 0x1f), 19)).toBe(true)
    expect(startsWithZeroBits(Uint8Array.of(0x00, 0x00, 0x20), 19)).toBe(false)
    expect(startsWithZeroBits(Uint8Array.of(0x00, 0x00, 0x20), 18)).toBe(true)
    expect(startsWithZeroBits(Uint8Array.of(0x00, 0x01), 16)).toBe(false)
    expect(startsWithZeroBits(Uint8Array.of(0x00, 0x01), 15)).toBe(true)
    expect(startsWithZeroBits(Uint8Array.of(0x00, 0x01), 0)).toBe(true)
    expect(startsWithZeroBits(Uint8Array.of(0x80), 1)).toBe(false)
  })
})
