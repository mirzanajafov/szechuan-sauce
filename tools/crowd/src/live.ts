import { type DemoCrowd, isHold, type PurchaseAnswer, purchaseAnswer } from '@szechuan/contracts'
import { type Contender, earlierLoserShare } from '@szechuan/invariants'
import { heardBody, latencyFromSchedule, type RequestRecord, summarize } from '@szechuan/loadgen'

const saysFinalNo = (answer: PurchaseAnswer | undefined) => answer?.outcome === 'ended' || (answer?.outcome === 'sold_out' && answer.final)

export function crowdNumbers(records: readonly RequestRecord[], arrivalOf: (buyer: number) => number, buyers: number): DemoCrowd {
  const asks = records.filter((record) => record.type === 'purchase' || record.type === 'poll')
  const winners = new Set(asks.filter((record) => isHold(purchaseAnswer(heardBody(record)))).map((record) => record.buyer))
  const losers = new Set(asks.filter((record) => !winners.has(record.buyer) && saysFinalNo(purchaseAnswer(heardBody(record)))).map((record) => record.buyer))
  const contenders: Contender[] = [...winners, ...losers].map((buyer) => ({ at: arrivalOf(buyer), won: winners.has(buyer) }))
  const holdLatencies = asks.filter((record) => isHold(purchaseAnswer(record.answer))).map(latencyFromSchedule)
  return {
    buyers,
    winners: winners.size,
    holdP99Ms: holdLatencies.length === 0 ? null : summarize(holdLatencies).p99,
    earlierLoserShare: earlierLoserShare(contenders),
  }
}
