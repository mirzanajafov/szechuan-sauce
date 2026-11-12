import type { BalancerCounts } from './proxy.ts'
import { latencyFromSchedule, queueWait, type RequestRecord, summarize } from './records.ts'

const turnedAway = (record: RequestRecord) => record.delivery === 'failed' && record.leftQueueAt === null

export function rateSummary(records: readonly RequestRecord[], balancer: readonly BalancerCounts[]) {
  const timed = records.filter((record) => !turnedAway(record))
  return {
    latency: summarize(timed.map(latencyFromSchedule)),
    latencyFromDispatch: summarize(timed.flatMap((record) => (record.leftQueueAt === null ? [] : [record.endedAt - record.leftQueueAt]))),
    scheduleLag: summarize(records.map((record) => record.sentAt - record.scheduledAt)),
    queueWait: summarize(timed.map(queueWait)),
    unanswered: records.filter((record) => record.delivery !== 'answered').length,
    notOk: records.filter((record) => record.delivery === 'answered' && record.status !== 200).length,
    records: records.map((record) => [record.scheduledAt, record.endedAt]),
    balancer,
  }
}
