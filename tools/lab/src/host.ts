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

function exitStatus(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
}

function failed(command: readonly string[], status: number | null, said: string): Error {
  return new Error(`${command.join(' ')} failed with ${String(status)}: ${said}`)
}

function exited(child: ChildProcess, command: readonly string[], stderr = () => ''): Promise<void> {
  return exitStatus(child).then((status) => {
    if (status !== 0) throw failed(command, status, stderr())
  })
}

export async function run(program: string, args: readonly string[], input?: string): Promise<string> {
  const child = spawn(program, args)
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  await allSucceeded([exited(child, [program, ...args], () => stderr), pipeline(Readable.from(input === undefined ? [] : [input]), child.stdin)])
  return stdout
}

const logLine = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z /

export async function logLines(program: string, args: readonly string[], onLine: (line: string) => void): Promise<void> {
  const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let said = ''
  const logged = (line: string): boolean => {
    if (!logLine.test(line)) return false
    onLine(line)
    return true
  }
  const read = (input: Readable, take: (line: string) => unknown) =>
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
  const [status] = await Promise.all([
    exitStatus(child),
    read(child.stdout, logged),
    read(child.stderr, (line) => {
      if (!logged(line) && line !== '') said = line
    }),
  ])
  if (status !== 0) throw failed([program, ...args], status, said)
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
  docker: (args, input) => run('docker', args, input),
  logs: (container, onLine, since) => logLines('docker', logsCommand(container, since), onLine),
}

export function overSsh(server: string): Host {
  const remote = (args: readonly string[]) => [server, ['docker', ...args].map(quote).join(' ')]
  return {
    local: false,
    docker: (args, input) => run('ssh', remote(args), input),
    logs: (container, onLine, since) => logLines('ssh', remote(logsCommand(container, since)), onLine),
  }
}
