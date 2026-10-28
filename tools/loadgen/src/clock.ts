export function now(): number {
  return performance.timeOrigin + performance.now()
}

export async function sleepUntil(at: number): Promise<void> {
  const wait = at - now()
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
}
