import { describe, expect, it } from 'vitest'
import { pipe, quote, run, runWithCue } from '../src/host.ts'

describe('running commands', () => {
  it('quotes each argument for the remote shell, single quotes included', () => {
    expect(quote("printf '%s\\n' 'SELECT 1;'")).toBe(`'printf '\\''%s\\n'\\'' '\\''SELECT 1;'\\'''`)
  })

  it('feeds a command its input and returns what it printed', async () => {
    await expect(run('node', ['-e', 'process.stdin.pipe(process.stdout)'], 'spike')).resolves.toBe('spike')
  })

  it('fails with the exit status of a command that quits without reading its input, instead of crashing', async () => {
    await expect(run('node', ['-e', 'process.exit(3)'], 'x'.repeat(4_000_000))).rejects.toThrow('failed with 3')
  })

  it('fails with the exit status of a pipe whose end quits before reading everything, instead of crashing', async () => {
    const source = 'process.stdout.on("error", () => process.exit(1)); process.stdout.write("x".repeat(4_000_000))'
    await expect(pipe(['node', '-e', source], ['node', '-e', 'process.exit(3)'])).rejects.toThrow('failed with 3')
  })

  it('acts on a cue the command prints while it runs, and returns what it printed once both are done', async () => {
    const acted: string[] = []
    const command = 'console.error("ready"); setTimeout(() => console.log("done"), 200)'
    const printed = await runWithCue('node', ['-e', command], 'ready', async () => {
      acted.push('cue')
      await Promise.resolve()
    })
    expect({ acted, printed }).toEqual({ acted: ['cue'], printed: 'done\n' })
  })

  it('stops the command when acting on the cue fails, instead of waiting for it to end', async () => {
    const startedAt = Date.now()
    const failing = runWithCue('node', ['-e', 'console.error("ready"); setTimeout(() => undefined, 20_000)'], 'ready', () =>
      Promise.reject(new Error('pause failed')),
    )

    await expect(failing).rejects.toThrow('pause failed')
    expect(Date.now() - startedAt).toBeLessThan(10_000)
  })

  it('fails when the command ends before it prints the cue', async () => {
    await expect(runWithCue('node', ['-e', 'console.error("other")'], 'ready', () => Promise.resolve())).rejects.toThrow('ended before it printed ready')
  })
})
