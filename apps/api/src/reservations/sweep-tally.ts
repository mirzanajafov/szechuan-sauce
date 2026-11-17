export const tallyWindowMs = 1000

export interface SweepWindow {
  spanMs: number
  released: number
  tickMs: readonly number[]
}

export function sweptLine({ spanMs, released, tickMs }: SweepWindow): string {
  const busyMs = tickMs.reduce((sum, ms) => sum + ms, 0)
  const ticks = tickMs.map((ms) => ms.toFixed(2)).join(' ')
  return `swept ${String(released)} expired holds in ${String(tickMs.length)} ticks over ${spanMs.toFixed(0)} ms, busy ${busyMs.toFixed(2)} ms: ${ticks}`
}

export class SweepTally {
  private startedAt: number
  private released = 0
  private tickMs: number[] = []

  constructor(startedAt: number) {
    this.startedAt = startedAt
  }

  tick(ms: number, released: number, now: number): SweepWindow | undefined {
    this.tickMs.push(ms)
    this.released += released
    if (now - this.startedAt < tallyWindowMs) return undefined
    const window = { spanMs: now - this.startedAt, released: this.released, tickMs: this.tickMs }
    this.startedAt = now
    this.released = 0
    this.tickMs = []
    return window
  }
}
