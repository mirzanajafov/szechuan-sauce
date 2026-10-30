export function now(): number {
  return performance.timeOrigin + performance.now()
}

export async function sleepUntil(at: number): Promise<void> {
  for (let wait = at - now(); wait > 0; wait = at - now()) await new Promise((resolve) => setTimeout(resolve, wait))
}
