import { type DemoCrowd, isFinalNo, isHold, purchaseAnswer } from '@szechuan/contracts'
import { type Contender, earlierLoserShare } from '@szechuan/invariants'
import { heardBody, type RequestRecord, summarize } from '@szechuan/loadgen'

export class CrowdTally {
  private readonly winners = new Set<number>()
  private readonly losers = new Set<number>()
  private readonly firstAsked = new Map<number, number>()
  private readonly pressedAt = new Map<string, number>()
  private readonly pressToHoldMs: number[] = []
  private readonly startsAt: number

  constructor(startsAt: number) {
    this.startsAt = startsAt
  }

  add(record: RequestRecord): void {
    if (record.type === 'pay' || record.type === 'cancel') return
    this.firstAsked.set(record.buyer, Math.min(this.firstAsked.get(record.buyer) ?? record.scheduledAt, record.scheduledAt))
    if (record.type !== 'purchase' && record.type !== 'poll') return
    const heard = purchaseAnswer(heardBody(record))
    if (isHold(heard)) {
      this.winners.add(record.buyer)
      this.losers.delete(record.buyer)
    } else if (isFinalNo(heard) && !this.winners.has(record.buyer)) {
      this.losers.add(record.buyer)
    }
    const answer = record.delivery === 'answered' ? purchaseAnswer(record.answer) : undefined
    if (record.type === 'purchase' && answer?.outcome === 'queued') this.pressedAt.set(answer.requestId, record.scheduledAt)
    if (answer?.outcome !== 'held') return
    const pressedAt = record.type === 'purchase' ? record.scheduledAt : record.requestId === undefined ? undefined : this.pressedAt.get(record.requestId)
    if (pressedAt !== undefined) this.pressToHoldMs.push(record.endedAt - pressedAt)
  }

  numbers(buyers: number): DemoCrowd {
    const contenders = [...this.firstAsked].flatMap(([buyer, asked]): Contender[] => {
      const at = Math.max(this.startsAt, asked)
      if (this.winners.has(buyer)) return [{ at, won: true }]
      return this.losers.has(buyer) ? [{ at, won: false }] : []
    })
    return {
      buyers,
      winners: this.winners.size,
      holdP99Ms: this.pressToHoldMs.length === 0 ? null : summarize(this.pressToHoldMs).p99,
      earlierLoserShare: earlierLoserShare(contenders),
    }
  }
}

export function crowdNumbers(records: readonly RequestRecord[], startsAt: number, buyers: number): DemoCrowd {
  const tally = new CrowdTally(startsAt)
  for (const record of records) tally.add(record)
  return tally.numbers(buyers)
}

export async function writingWhile<T>(
  work: () => Promise<T>,
  writes: { tick: () => Promise<void>; last: () => Promise<void> },
  everyMs: number,
  onError: (error: unknown) => void,
): Promise<T> {
  const timer = setInterval(() => {
    writes.tick().catch(onError)
  }, everyMs)
  let done: T
  try {
    done = await work()
  } finally {
    clearInterval(timer)
  }
  await writes.last().catch(onError)
  return done
}
