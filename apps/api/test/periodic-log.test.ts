import { ConsoleLogger, Logger } from '@nestjs/common'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { parseTickFailures } from '../../../tools/lab/src/container-logs.ts'
import { Periodic } from '../src/periodic.ts'

function capturedAsDocker(stream: NodeJS.WriteStream, lines: string[], clock: () => string): void {
  vi.spyOn(stream, 'write').mockImplementation((chunk: string | Uint8Array) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString()
    for (const line of text.split('\n').filter(Boolean)) lines.push(`${clock()} ${line}`)
    return true
  })
}

describe("a periodic task's log, as the lab reads it from a worker container", () => {
  it('gives a task that failed and then worked again as one failed tick with its recovery, from both streams Nest prints to', async () => {
    vi.stubEnv('NO_COLOR', '1')
    const lines: string[] = []
    let tick = 0
    const clock = () => `2026-11-07T19:21:0${String((tick += 1))}.000000001Z`
    capturedAsDocker(process.stdout, lines, clock)
    capturedAsDocker(process.stderr, lines, clock)
    onTestFinished(() => {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      Logger.overrideLogger(false)
    })
    Logger.overrideLogger(new ConsoleLogger())
    const work = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('canceling statement due to statement timeout')).mockResolvedValue(undefined)
    const periodic = new Periodic('ExpirySweeper', 'sweeping expired holds', 60_000, work)

    await periodic.step()
    await periodic.step()

    expect(parseTickFailures('szechuan-lab-worker-1', lines.join('\n'))).toEqual([
      {
        worker: 'szechuan-lab-worker-1',
        at: '2026-11-07T19:21:01.000000001Z',
        task: 'sweeping expired holds',
        failure: 'canceling statement due to statement timeout',
        recoveredAt: '2026-11-07T19:21:02.000000001Z',
      },
    ])
  })
})
