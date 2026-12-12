import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { allSucceeded } from './settle.ts'

export interface Host {
  local: boolean
  docker(args: readonly string[], input?: string): Promise<string>
  logs(container: string, onLine: (line: string) => void, since?: string): Promise<void>
}

export function quote(arg: string): string {
  return `'${arg.replaceAll("'", `'\\''`)}'`
}

function exited(child: ChildProcess, command: readonly string[], stderr = () => ''): Promise<void> {
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (status, signal) => {
      if (status === 0) resolve()
      else reject(new Error(`${command.join(' ')} failed with ${String(status ?? signal)}: ${stderr()}`))
    })
  })
}

export interface RunOptions {
  input?: string
  environment?: NodeJS.ProcessEnv
  verbatim?: boolean
  timeoutMs?: number
  name?: string
}

export async function run(
  program: string,
  args: readonly string[],
  { input, environment, verbatim = false, timeoutMs, name }: RunOptions = {},
): Promise<string> {
  const child = spawn(program, args, {
    windowsVerbatimArguments: verbatim,
    timeout: timeoutMs,
    ...(environment && { env: { ...process.env, ...environment } }),
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  const said = () => (child.killed ? `no exit within ${String(timeoutMs)} ms` : stderr)
  await allSucceeded([
    exited(child, name === undefined ? [program, ...args] : [name], said),
    pipeline(Readable.from(input === undefined ? [] : [input]), child.stdin),
  ])
  return stdout
}

const logLine = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z /

export async function logLines(program: string, args: readonly string[], onLine: (line: string) => void): Promise<void> {
  const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let said = ''
  const read = (input: Readable, take: (line: string) => void) =>
    new Promise<void>((resolve) => {
      let partial = ''
      input.setEncoding('utf8')
      input.on('data', (chunk: string) => {
        const lines = (partial + chunk).split(/\r?\n/)
        partial = lines.pop() ?? ''
        lines.forEach(take)
      })
      input.on('end', () => {
        take(partial)
      })
      input.on('close', resolve)
    })
  await allSucceeded([
    exited(child, [program, ...args], () => said),
    read(child.stdout, (line) => {
      if (logLine.test(line)) onLine(line)
    }),
    read(child.stderr, (line) => {
      if (logLine.test(line)) onLine(line)
      else if (line !== '') said = line
    }),
  ])
}

export async function runWithCue(program: string, args: readonly string[], cue: string, onCue: () => Promise<void>): Promise<string> {
  const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
  const cued = new Promise<void>((resolve) => {
    createInterface({ input: child.stderr }).on('line', (line) => {
      stderr += `${line}\n`
      if (line === cue) resolve()
    })
  })
  const exit = exited(child, [program, ...args], () => stderr)
  await Promise.race([
    cued,
    exit.then(() => {
      throw new Error(`${program} ended before it printed ${cue}: ${stderr}`)
    }),
  ])
  const acted = Promise.resolve()
    .then(onCue)
    .catch((error: unknown) => {
      child.kill()
      throw error
    })
  await allSucceeded([acted, exit])
  return stdout
}

type Command = readonly [string, ...string[]]

export async function pipe(source: Command, sink: Command): Promise<void> {
  const [sourceProgram, ...sourceArgs] = source
  const [sinkProgram, ...sinkArgs] = sink
  const from = spawn(sourceProgram, sourceArgs, { stdio: ['ignore', 'pipe', 'inherit'] })
  const to = spawn(sinkProgram, sinkArgs, { stdio: ['pipe', 'ignore', 'inherit'] })
  await allSucceeded([exited(from, source), exited(to, sink), pipeline(from.stdout, to.stdin)])
}

const logsCommand = (container: string, since?: string) => ['logs', '--timestamps', ...(since === undefined ? [] : ['--since', since]), container]

export const laptop: Host = {
  local: true,
  docker: (args, input) => run('docker', args, input === undefined ? {} : { input }),
  logs: (container, onLine, since) => logLines('docker', logsCommand(container, since), onLine),
}

export function overSsh(server: string): Host {
  const remote = (args: readonly string[]) => [server, ['docker', ...args].map(quote).join(' ')]
  return {
    local: false,
    docker: (args, input) => run('ssh', remote(args), input === undefined ? {} : { input }),
    logs: (container, onLine, since) => logLines('ssh', remote(logsCommand(container, since)), onLine),
  }
}
