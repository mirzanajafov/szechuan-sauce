import { sha256 } from '@noble/hashes/sha2.js'

export const subPuzzles = 8
export const defaultDifficulty = 18
export const hardestDifficulty = 28
const seedBytes = 32
const counterBytes = 4
const counterLimit = 2 ** (8 * counterBytes)
export const preimageBytes = seedBytes + 1 + counterBytes

export interface Solved {
  solution: number[]
  hashes: number
}

export const seedOf = (challenge: string): Uint8Array => sha256(new TextEncoder().encode(challenge))

function hashOfCounter(seed: Uint8Array, puzzle: number): (counter: number) => Uint8Array {
  const input = new Uint8Array(preimageBytes)
  input.set(seed)
  input[seedBytes] = puzzle
  const view = new DataView(input.buffer)
  return (counter) => {
    view.setUint32(seedBytes + 1, counter)
    return sha256(input)
  }
}

export function startsWithZeroBits(hash: Uint8Array, bits: number): boolean {
  const wholeBytes = Math.floor(bits / 8)
  for (let index = 0; index < wholeBytes; index += 1) if (hash[index] !== 0) return false
  const restBits = bits % 8
  return restBits === 0 || (hash[wholeBytes] ?? 0) >> (8 - restBits) === 0
}

export function solve(challenge: string, difficulty: number): Solved {
  const seed = seedOf(challenge)
  const solution: number[] = []
  let hashes = 0
  for (let puzzle = 0; puzzle < subPuzzles; puzzle += 1) {
    const hashOf = hashOfCounter(seed, puzzle)
    let counter = 0
    for (;;) {
      hashes += 1
      if (startsWithZeroBits(hashOf(counter), difficulty)) break
      counter += 1
      if (counter === counterLimit) throw new Error(`sub-puzzle ${String(puzzle)} has no 32-bit counter at ${String(difficulty)} bits`)
    }
    solution.push(counter)
  }
  return { solution, hashes }
}

export function verify(challenge: string, difficulty: number, solution: readonly unknown[]): boolean {
  if (solution.length !== subPuzzles) return false
  const seed = seedOf(challenge)
  return Array.from(solution).every(
    (counter, puzzle) =>
      typeof counter === 'number' &&
      Number.isInteger(counter) &&
      counter >= 0 &&
      counter < counterLimit &&
      startsWithZeroBits(hashOfCounter(seed, puzzle)(counter), difficulty),
  )
}
