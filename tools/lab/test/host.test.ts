import { describe, expect, it } from 'vitest'
import { logLines, pipe, quote, run, runWithCue } from '../src/host.ts'

describe('running commands', () => {
  it('quotes each argument for the remote shell, single quotes included', () => {
    expect(quote("printf '%s\\n' 'SELECT 1;'")).toBe(`'printf '\\''%s\\n'\\'' '\\''SELECT 1;'\\'''`)
  })

  it('feeds a command its input and returns what it printed', async () => {
    await expect(run('node', ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'spike' })).resolves.toBe('spike')
  })

  it('fails with the exit status of a command that quits without reading its input, instead of crashing', async () => {
    await expect(run('node', ['-e', 'process.exit(3)'], { input: 'x'.repeat(4_000_000) })).rejects.toThrow('failed with 3')
  })

  it('stops a command that runs past its time and names it, so one stuck call costs only what it was reading', async () => {
    const started = Date.now()
    await expect(run('node', ['-e', 'setTimeout(() => {}, 60_000)'], { timeoutMs: 300, name: 'the stuck read' })).rejects.toThrow(
      'the stuck read failed with SIGTERM: no exit within 300 ms',
    )
    expect(Date.now() - started).toBeLessThan(10_000)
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

  it('stops waiting for the command when acting on the cue fails', async () => {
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

describe('reading a log', () => {
  const checkpoint = '2026-11-07T19:21:00.000000000Z LOG:  checkpoint starting: immediate force wait'
  const failingRow = '2026-11-07T19:21:01.000000000Z DETAIL:  Failing row contains (7, account-a).'
  const printing = (...statements: string[]) => ['-e', statements.join('; ')]

  it('passes on every timestamped line from both streams, and nothing the command says of its own', async () => {
    const lines: string[] = []

    await logLines(
      'node',
      printing(`console.log(${JSON.stringify(checkpoint)})`, `console.error(${JSON.stringify(failingRow)})`, 'console.error("a warning")'),
      (line) => lines.push(line),
    )

    expect(lines.sort()).toEqual([checkpoint, failingRow])
  })

  it('fails with the exit status and the last line the command said of its own, never with the log it read', async () => {
    const reading = logLines(
      'node',
      printing(`console.error(${JSON.stringify(failingRow)})`, 'console.error("error from daemon in stream: unexpected EOF")', 'process.exitCode = 1'),
      () => undefined,
    )

    await expect(reading).rejects.toThrow(/ failed with 1: error from daemon in stream: unexpected EOF$/)
  })

  it('ends a line only at a newline, so a carriage return inside a failing row keeps the row in its log line and out of the error', async () => {
    const withReturn = '2026-11-07T19:21:01.000000000Z DETAIL:  Failing row contains (a\rsecret).'
    const lines: string[] = []
    const reading = logLines(
      'node',
      printing('console.error("error from daemon in stream: unexpected EOF")', `console.error(${JSON.stringify(withReturn)})`, 'process.exitCode = 1'),
      (line) => lines.push(line),
    )

    await expect(reading).rejects.toThrow(/ failed with 1: error from daemon in stream: unexpected EOF$/)
    expect(lines).toEqual([withReturn])
  })

  it("names the command's last line even when it ends without a newline", async () => {
    const reading = logLines('node', printing('process.stderr.write("error from daemon in stream: unexpected EOF")', 'process.exitCode = 1'), () => undefined)

    await expect(reading).rejects.toThrow(/ failed with 1: error from daemon in stream: unexpected EOF$/)
  })

  it.skipIf(process.platform === 'win32')(
    'names that last line when it only arrives after the command has exited, from a process still holding stderr open, which Linux keeps and Windows closes',
    async () => {
      const late = 'setTimeout(() => process.stderr.write("error from daemon in stream: unexpected EOF"), 200)'
      const holding = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(late)}], { stdio: ["ignore", "ignore", "inherit"] }).unref()`
      const reading = logLines('node', printing(holding, 'process.exitCode = 1'), () => undefined)

      await expect(reading).rejects.toThrow(/ failed with 1: error from daemon in stream: unexpected EOF$/)
    },
  )

  it('names the reason from stderr, where the command gives it, and not a cut line on stdout that comes after it', async () => {
    const cut = 'setTimeout(() => { process.stdout.write("2026-11-07T19:2"); process.exitCode = 1 }, 100)'
    const reading = logLines('node', printing('process.stderr.write("error from daemon in stream: unexpected EOF\\n")', cut), () => undefined)

    await expect(reading).rejects.toThrow(/ failed with 1: error from daemon in stream: unexpected EOF$/)
  })

  it('takes a carriage return before a newline as part of the line ending, the way ssh ends its own lines', async () => {
    const lines: string[] = []
    const reading = logLines(
      'node',
      printing(
        `process.stdout.write(${JSON.stringify(`${checkpoint}\r\n`)})`,
        'process.stderr.write("Connection to example-host closed.\\r\\n")',
        'process.exitCode = 255',
      ),
      (line) => lines.push(line),
    )

    await expect(reading).rejects.toThrow(/ failed with 255: Connection to example-host closed\.$/)
    expect(lines).toEqual([checkpoint])
  })
})
