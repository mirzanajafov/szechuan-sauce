import { setTimeout as sleep } from 'node:timers/promises'
import { seedBuyers } from './buyers.ts'
import { readCrowdConfig } from './config.ts'
import { unsettledDemoDrop } from './drops.ts'
import { openCrowd, runDrop } from './run-drop.ts'

const pollMs = 1000

const crowd = openCrowd(readCrowdConfig(process.env))
await seedBuyers(crowd.pool, crowd.config.buyers)
console.log(`the crowd is ready: ${String(crowd.config.buyers)} buyers over ${String(crowd.config.windowMs)} ms against ${crowd.config.apiUrls.join(', ')}`)

let lastDropId: number | undefined
for (;;) {
  const drop = await unsettledDemoDrop(crowd.pool)
  if (drop && drop.id !== lastDropId) {
    lastDropId = drop.id
    const report = await runDrop(crowd, drop)
    const verdict = report.verdict.state === 'checked' ? `${String(report.verdict.violations.length)} violations` : report.verdict.state
    console.log(
      `drop ${String(drop.id)} (${drop.approach}${drop.room ? ', room' : ''}): ${String(report.buyers)} buyers sent, ${String(report.holds)} holds and ${String(report.orders)} orders told, checked in ${String(report.checkMs)} ms, ${verdict}`,
    )
  }
  await sleep(pollMs)
}
