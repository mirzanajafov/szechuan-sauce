import { describe, expect, it } from 'vitest'
import { type Contender, earlierLoserShare, pairInversionRate } from '../src/fairness.ts'

function bruteForceInversionRate(contenders: readonly Contender[]): number | null {
  let inverted = 0
  let compared = 0
  for (const winner of contenders.filter((contender) => contender.won)) {
    for (const loser of contenders.filter((contender) => !contender.won)) {
      if (loser.at === winner.at) continue
      compared += 1
      if (loser.at < winner.at) inverted += 1
    }
  }
  return compared === 0 ? null : inverted / compared
}

function bruteForceEarlierLoserShare(contenders: readonly Contender[]): number | null {
  const winners = contenders.filter((contender) => contender.won)
  const losers = contenders.filter((contender) => !contender.won)
  if (winners.length === 0 || losers.length === 0 || winners.every((winner) => losers.every((loser) => loser.at === winner.at))) return null
  return winners.filter((winner) => losers.some((loser) => loser.at < winner.at)).length / winners.length
}

function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

describe('fairness', () => {
  it('is perfect when every winner arrived before every loser, and a coin toss when they interleave', () => {
    const ordered = [1, 2, 3, 4].map((at) => ({ at, won: at <= 2 }))
    const interleaved = [1, 2, 3, 4].map((at) => ({ at, won: at % 2 === 0 }))

    expect(pairInversionRate(ordered)).toBe(0)
    expect(earlierLoserShare(ordered)).toBe(0)
    expect(pairInversionRate(interleaved)).toBe(0.75)
    expect(earlierLoserShare(interleaved)).toBe(1)
  })

  it('leaves pairs that arrived at the same moment out, since the lottery makes them equal on purpose', () => {
    expect(
      pairInversionRate([
        { at: 0, won: true },
        { at: 0, won: false },
        { at: 5, won: false },
      ]),
    ).toBe(0)
  })

  it('has nothing to say without both a winner and a loser', () => {
    for (const won of [true, false]) {
      const oneSide = [0, 5].map((at) => ({ at, won }))

      expect(pairInversionRate(oneSide)).toBeNull()
      expect(earlierLoserShare(oneSide)).toBeNull()
    }
  })

  it('has nothing to say when every winner and loser arrived at the same moment', () => {
    const tied = [
      { at: 0, won: true },
      { at: 0, won: false },
    ]

    expect(pairInversionRate(tied)).toBeNull()
    expect(earlierLoserShare(tied)).toBeNull()
  })

  it('agrees with the brute-force definitions on random contenders', () => {
    const random = seeded(42)
    for (let round = 0; round < 200; round += 1) {
      const contenders = Array.from({ length: 1 + Math.floor(random() * 40) }, () => ({ at: Math.floor(random() * 10), won: random() < 0.4 }))

      expect(pairInversionRate(contenders)).toBe(bruteForceInversionRate(contenders))
      expect(earlierLoserShare(contenders)).toBe(bruteForceEarlierLoserShare(contenders))
    }
  })
})
