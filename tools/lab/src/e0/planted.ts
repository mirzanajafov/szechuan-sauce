import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { type BusyProcess, windowsProcesses } from '../environment.ts'
import { laptop } from '../host.ts'
import { brokenRules, busyProcesses, noiseDuring } from '../quiet.ts'
import { cleaningUp } from '../settle.ts'
import { images, label } from '../system.ts'
import type { QuietWatch } from '../watch.ts'

const leadMs = 10_000
const windowMs = 30_000
const burner = `${label}-burner`
const vmCores = 2
const windowsLoops = 3
const loopLifetimeMs = leadMs + windowMs + 15_000

const nothing = () => Promise.resolve()

function watchedWindow(watch: QuietWatch, stop: () => Promise<void>, during: () => Promise<BusyProcess[]> = () => Promise.resolve([])) {
  return cleaningUp(async () => {
    await sleep(leadMs)
    const startedAt = Date.now()
    const [busy] = await Promise.all([during(), sleep(windowMs)])
    const stats = watch.quietIn({ startedAt, endedAt: Date.now() })
    return { stats, noise: noiseDuring(stats), broken: brokenRules(stats), busy }
  }, [stop])
}

async function burnInVm(script: string): Promise<() => Promise<void>> {
  await laptop.docker(['run', '-d', '--rm', '--name', burner, '--label', label, images.postgres, 'sh', '-c', script])
  return async () => {
    await laptop.docker(['rm', '-f', burner])
  }
}

function burnOnWindows(): () => Promise<void> {
  const loop = `const end = Date.now() + ${String(loopLifetimeMs)}; while (Date.now() < end) {}`
  const loops = Array.from({ length: windowsLoops }, () => spawn(process.execPath, ['-e', loop], { stdio: 'ignore' }))
  return () => {
    for (const loop of loops) loop.kill()
    return Promise.resolve()
  }
}

export async function plantedInterference(watch: QuietWatch) {
  const idle = await watchedWindow(watch, nothing)
  const vmCpu = await watchedWindow(watch, await burnInVm(`for i in $(seq ${String(vmCores)}); do (while :; do :; done) & done; wait`))
  const vmIo = await watchedWindow(watch, await burnInVm('while :; do dd if=/dev/zero of=/tmp/plant bs=1M count=64 conv=fsync 2>/dev/null; done'))
  const windowsCpu = await watchedWindow(watch, burnOnWindows(), async () => busyProcesses(await windowsProcesses()))
  const halfCore = 100 / availableParallelism() / 2
  const loopsNamed = windowsCpu.busy.filter((process) => /^node(#\d+)?$/.test(process.name) && process.percentOfMachine >= halfCore).length
  return {
    idle: { stats: idle.stats, noise: idle.noise, passes: idle.noise.length === 0 },
    vmCpu: { cores: vmCores, stats: vmCpu.stats, noise: vmCpu.noise, passes: vmCpu.broken.includes('othersMean') },
    vmIo: { stats: vmIo.stats, noise: vmIo.noise, passes: vmIo.broken.includes('othersIo') },
    windowsCpu: { loops: windowsLoops, ...windowsCpu, loopsNamed, passes: windowsCpu.broken.includes('windowsMean') && loopsNamed >= windowsLoops },
  }
}
