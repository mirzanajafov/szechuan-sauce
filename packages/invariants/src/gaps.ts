export function longestGap(times: readonly number[], from: number, to: number): number {
  let longest = 0
  let previous = from
  for (const time of times.filter((time) => time > from && time < to).sort((a, b) => a - b)) {
    longest = Math.max(longest, time - previous)
    previous = time
  }
  return Math.max(longest, to - previous)
}
