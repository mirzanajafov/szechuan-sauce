import { now, sleepUntil } from './clock.ts'
import { type Exchange, ProxyLayer } from './proxy.ts'
import { latencyFromSchedule, Recorder, summarize } from './records.ts'
import { constantArrivals } from './schedule.ts'

const [origin, target, rate, duration] = process.argv.slice(2)
if (!origin || !target || !rate || !duration) throw new Error('usage: rate.ts <origin> <path> <per second> <duration ms>')

const perSecond = Number(rate)
const proxy = new ProxyLayer([origin], 256)
const exchange: Exchange = { method: 'GET', path: target, headers: {} }

async function probe(recorder: Recorder, durationMs: number): Promise<void> {
  const startsAt = now() + 500
  await Promise.all(
    constantArrivals(perSecond, durationMs).map(async (offset, index) => {
      const scheduledAt = startsAt + offset
      await sleepUntil(scheduledAt)
      await recorder.send(index, 'probe', null, exchange, scheduledAt)
    }),
  )
}

await probe(new Recorder(proxy), 2000)
const recorder = new Recorder(proxy)
await probe(recorder, Number(duration))
await proxy.close()

const answered = recorder.records.filter((record) => record.delivery === 'answered')
process.stdout.write(
  JSON.stringify({
    latency: summarize(answered.map(latencyFromSchedule)),
    scheduleLag: summarize(recorder.records.map((record) => record.sentAt - record.scheduledAt)),
    unanswered: recorder.records.length - answered.length,
    records: answered.map((record) => [record.scheduledAt, record.endedAt]),
  }),
)
