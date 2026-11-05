export interface Contender {
  at: number
  won: boolean
}

function comparable(contenders: readonly Contender[]): boolean {
  const [first] = contenders
  return (
    contenders.some((contender) => contender.won) &&
    contenders.some((contender) => !contender.won) &&
    contenders.some((contender) => contender.at !== first?.at)
  )
}

export function earlierLoserShare(contenders: readonly Contender[]): number | null {
  if (!comparable(contenders)) return null
  const winners = contenders.filter((contender) => contender.won)
  const firstLoser = contenders.reduce((first, contender) => (contender.won ? first : Math.min(first, contender.at)), Infinity)
  return winners.filter((winner) => winner.at > firstLoser).length / winners.length
}

export function pairInversionRate(contenders: readonly Contender[]): number | null {
  if (!comparable(contenders)) return null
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
  return inverted / compared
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
