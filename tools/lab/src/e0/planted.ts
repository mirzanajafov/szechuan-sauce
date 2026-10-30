import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { windowsProcesses } from '../environment.ts'
import { laptop } from '../host.ts'
import { noiseDuring, processNoise } from '../quiet.ts'
import { cleaningUp } from '../settle.ts'
import { images, label } from '../system.ts'
import type { QuietWatch } from '../watch.ts'

const leadMs = 10_000
const windowMs = 30_000
const burner = `${label}-burner`
const vmCores = 2
const windowsLoops = 3

const nothing = () => Promise.resolve()

function judged(watch: QuietWatch, stop: () => Promise<void>, during: () => Promise<string[]> = () => Promise.resolve([])) {
  return cleaningUp(async () => {
    await sleep(leadMs)
    const startedAt = Date.now()
    const [busy] = await Promise.all([during(), sleep(windowMs)])
    const stats = watch.quietIn({ startedAt, endedAt: Date.now() })
    return { stats, noise: noiseDuring(stats), busy }
  }, [stop])
}

async function burnInVm(script: string): Promise<() => Promise<void>> {
  await laptop.docker(['run', '-d', '--rm', '--name', burner, '--label', label, images.postgres, 'sh', '-c', script])
  return async () => {
    await laptop.docker(['rm', '-f', burner])
  }
}

function burnOnWindows(): () => Promise<void> {
  const loops = Array.from({ length: windowsLoops }, () => spawn(process.execPath, ['-e', 'for (;;) {}'], { stdio: 'ignore' }))
  return () => {
    for (const loop of loops) loop.kill()
    return Promise.resolve()
  }
}

export async function plantedInterference(watch: QuietWatch) {
  const idle = await judged(watch, nothing)
  const vmCpu = await judged(watch, await burnInVm(`for i in $(seq ${String(vmCores)}); do (while :; do :; done) & done; wait`))
  const vmIo = await judged(watch, await burnInVm('while :; do dd if=/dev/zero of=/tmp/plant bs=1M count=64 conv=fsync 2>/dev/null; done'))
  const windowsCpu = await judged(watch, burnOnWindows(), async () => processNoise(await windowsProcesses()))
  return {
    idle: { stats: idle.stats, noise: idle.noise, passes: idle.noise.length === 0 },
    vmCpu: { cores: vmCores, stats: vmCpu.stats, noise: vmCpu.noise, passes: vmCpu.noise.length > 0 },
    vmIo: { stats: vmIo.stats, noise: vmIo.noise, passes: vmIo.noise.length > 0 },
    windowsCpu: { loops: windowsLoops, ...windowsCpu, passes: windowsCpu.noise.length > 0 && windowsCpu.busy.length > 0 },
  }
}
