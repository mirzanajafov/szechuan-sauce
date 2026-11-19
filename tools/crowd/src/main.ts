import { writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { connectionsPerInstance, ProxyLayer } from '@szechuan/loadgen'
import { seedBuyers } from './buyers.ts'
import { readCrowdConfig } from './config.ts'
import { type DemoDrop, unsettledDemoDrop } from './drops.ts'
import { closeCrowd, type DropReport, openCrowd, runDrop, writeVerdict } from './run-drop.ts'

const pollMs = 1000
const heartbeatFile = '/tmp/crowd-alive'
const heartbeatMs = 5000

const crowd = openCrowd(readCrowdConfig(process.env))
let proxy: ProxyLayer | undefined

process.once('SIGTERM', () => {
  console.log('the crowd is stopping')
  Promise.all([proxy?.close(), closeCrowd(crowd)]).then(
    () => process.exit(0),
    (error: unknown) => {
      console.error('the crowd could not close cleanly:', error)
      process.exit(1)
    },
  )
})

function reportLine(drop: DemoDrop, report: DropReport): string {
  const verdict = report.verdict.state === 'checked' ? `${String(report.verdict.violations.length)} violations` : report.verdict.state
  return [
    `drop ${String(drop.id)} (${drop.approach}${drop.room ? ', room' : ''}): ${String(report.buyers)} buyers sent,`,
    `${String(report.holds)} holds and ${String(report.orders)} orders told, ${String(report.limited)} requests rate limited,`,
    `sent ${String(report.scheduleLagP99Ms)} ms behind schedule at p99,`,
    `checked in ${String(report.checkMs)} ms, ${verdict}`,
  ].join(' ')
}

async function crowdOn(drop: DemoDrop): Promise<void> {
  proxy = new ProxyLayer(crowd.config.apiUrls, connectionsPerInstance)
  try {
    console.log(reportLine(drop, await runDrop(crowd, drop, proxy)))
  } catch (error) {
    console.error(`the crowd stopped on drop ${String(drop.id)}:`, error)
    await writeVerdict(crowd.redis, drop.id, { state: 'unchecked', reason: 'the crowd stopped on this drop' }).catch((failure: unknown) => {
      console.error(`and could not write drop ${String(drop.id)}'s verdict:`, failure)
    })
  } finally {
    proxy = undefined
  }
}

await seedBuyers(crowd.pool, crowd.config.buyers)
console.log(`the crowd is ready: ${String(crowd.config.buyers)} buyers over ${String(crowd.config.windowMs)} ms against ${crowd.config.apiUrls.join(', ')}`)
const beat = () => {
  writeFileSync(heartbeatFile, new Date().toISOString())
}
beat()
setInterval(beat, heartbeatMs)

let lastDropId: number | undefined
for (;;) {
  const drop = await unsettledDemoDrop(crowd.pool).catch((error: unknown) => {
    console.error('the crowd could not read the demo drops:', error)
    return undefined
  })
  if (drop && drop.id !== lastDropId) {
    lastDropId = drop.id
    await crowdOn(drop)
  }
  await sleep(pollMs)
}
