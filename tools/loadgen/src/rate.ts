import { positive } from './arguments.ts'
import { now, sleepUntil } from './clock.ts'
import { type Exchange, ProxyLayer } from './proxy.ts'
import { latencyFromSchedule, Recorder, summarize } from './records.ts'
import { constantArrivals } from './schedule.ts'

const usage = 'usage: rate.ts <origin>[,<origin>...] <path> <per second> <warm-up ms> <duration ms> <connections per instance>'

const [origins, target, rate, warmUp, duration, connections] = process.argv.slice(2)
if (!origins || !target) throw new Error(usage)
const perSecond = positive(rate, usage)
const warmUpMs = positive(warmUp, usage)
const durationMs = positive(duration, usage)

const proxy = new ProxyLayer(origins.split(','), positive(connections, usage))
const exchange: Exchange = { method: 'GET', path: target, headers: {} }

async function probe(recorder: Recorder, forMs: number): Promise<void> {
  const startsAt = now() + 500
  await Promise.all(
    constantArrivals(perSecond, forMs).map(async (offset, index) => {
      const scheduledAt = startsAt + offset
      await sleepUntil(scheduledAt)
      await recorder.send(index, 'probe', null, exchange, scheduledAt)
    }),
  )
}

await probe(new Recorder(proxy), warmUpMs)
process.stderr.write('recording\n')
const recorder = new Recorder(proxy)
await probe(recorder, durationMs)
await proxy.close()

process.stdout.write(
  JSON.stringify({
    latency: summarize(recorder.records.map(latencyFromSchedule)),
    latencyFromDispatch: summarize(recorder.records.flatMap((record) => (record.leftQueueAt === null ? [] : [record.endedAt - record.leftQueueAt]))),
    scheduleLag: summarize(recorder.records.map((record) => record.sentAt - record.scheduledAt)),
    queueWait: summarize(recorder.records.flatMap((record) => (record.leftQueueAt === null ? [] : [record.leftQueueAt - record.sentAt]))),
    unanswered: recorder.records.filter((record) => record.delivery !== 'answered').length,
    notOk: recorder.records.filter((record) => record.delivery === 'answered' && record.status !== 200).length,
    records: recorder.records.map((record) => [record.scheduledAt, record.endedAt]),
  }),
)
