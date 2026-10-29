import { describe, expect, it } from 'vitest'
import { pipe, quote, run } from '../src/host.ts'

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
    const source = ['node', '-e', 'process.stdout.write("x".repeat(4_000_000))']

    await expect(pipe(source, ['node', '-e', 'process.exit(3)'])).rejects.toThrow('failed with 3')
  })
})
