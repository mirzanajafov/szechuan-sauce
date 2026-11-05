export interface Contender {
  at: number
  won: boolean
}

export function earlierLoserShare(contenders: readonly Contender[]): number | null {
  const winners = contenders.filter((contender) => contender.won)
  const moments = new Set(contenders.map((contender) => contender.at))
  if (winners.length === 0 || winners.length === contenders.length || moments.size === 1) return null
  const firstLoser = contenders.reduce((first, contender) => (contender.won ? first : Math.min(first, contender.at)), Infinity)
  return winners.filter((winner) => winner.at > firstLoser).length / winners.length
}

export function pairInversionRate(contenders: readonly Contender[]): number | null {
  const losers = contenders
    .filter((contender) => !contender.won)
    .map((loser) => loser.at)
    .sort((a, b) => a - b)
  let inverted = 0
  let compared = 0
  for (const winner of contenders) {
    if (!winner.won) continue
    const earlier = firstIndexWhere(losers, (at) => at >= winner.at)
    const tied = firstIndexWhere(losers, (at) => at > winner.at) - earlier
    inverted += earlier
    compared += losers.length - tied
  }
  return compared === 0 ? null : inverted / compared
}

function firstIndexWhere(sorted: readonly number[], reached: (value: number) => boolean): number {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (reached(sorted[middle] ?? Infinity)) high = middle
    else low = middle + 1
  }
  return low
}
