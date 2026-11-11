export interface Gap {
  from: number
  to: number
}

export function* gapsBetween(times: readonly number[], from: number, to: number): Generator<Gap> {
  let previous = from
  for (const time of [...times.filter((time) => time > from && time < to).sort((a, b) => a - b), to]) {
    yield { from: previous, to: time }
    previous = time
  }
}

export function longestGap(times: readonly number[], from: number, to: number): number {
  let longest = 0
  for (const gap of gapsBetween(times, from, to)) longest = Math.max(longest, gap.to - gap.from)
  return longest
}
