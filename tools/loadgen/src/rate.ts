import { now, sleepUntil } from './clock.ts'
import { type Exchange, ProxyLayer } from './proxy.ts'
import { latencyFromSchedule, Recorder, summarize } from './records.ts'
import { constantArrivals } from './schedule.ts'

const usage = 'usage: rate.ts <origin> <path> <per second> <warm-up ms> <duration ms>'
function positive(value: string | undefined): number {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) throw new Error(usage)
  return Number(value)
}

const [origin, target, rate, warmUp, duration] = process.argv.slice(2)
if (!origin || !target) throw new Error(usage)
const perSecond = positive(rate)
const warmUpMs = positive(warmUp)
const durationMs = positive(duration)

const proxy = new ProxyLayer([origin], 256)
const exchange: Exchange = { method: 'GET', path: target, headers: {} }

async function probe(recorder: Recorder, forMs: number, rate: number): Promise<void> {
  const startsAt = now() + 500
  await Promise.all(
    constantArrivals(rate, forMs).map(async (offset, index) => {
      const scheduledAt = startsAt + offset
      await sleepUntil(scheduledAt)
      await recorder.send(index, 'probe', null, exchange, scheduledAt)
    }),
  )
}

await probe(new Recorder(proxy), warmUpMs, perSecond)
process.stderr.write('recording\n')
const recorder = new Recorder(proxy)
await probe(recorder, durationMs, perSecond)
await proxy.close()

process.stdout.write(
  JSON.stringify({
    latency: summarize(recorder.records.map(latencyFromSchedule)),
    latencyFromDispatch: summarize(recorder.records.flatMap((record) => (record.leftQueueAt === null ? [] : [record.endedAt - record.leftQueueAt]))),
    scheduleLag: summarize(recorder.records.map((record) => record.sentAt - record.scheduledAt)),
    unanswered: recorder.records.filter((record) => record.delivery !== 'answered').length,
    notOk: recorder.records.filter((record) => record.delivery === 'answered' && record.status !== 200).length,
    records: recorder.records.map((record) => [record.scheduledAt, record.endedAt]),
  }),
)
