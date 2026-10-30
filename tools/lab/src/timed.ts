export interface Timed {
  startedAt: number
  endedAt: number
}

export async function timed<T>(measure: () => Promise<T>): Promise<T & Timed> {
  const startedAt = Date.now()
  const measured = await measure()
  return { ...measured, startedAt, endedAt: Date.now() }
}
