export function longestGap(times: readonly number[], from: number, to: number): number {
  const bounds = [from, ...times.filter((time) => time > from && time < to).sort((a, b) => a - b), to]
  return Math.max(...bounds.slice(1).map((time, index) => time - (bounds[index] ?? time)))
}
