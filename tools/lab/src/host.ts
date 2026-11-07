import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { allSucceeded } from './settle.ts'

export interface Host {
  local: boolean
  docker(args: readonly string[], input?: string): Promise<string>
  logs(container: string, since?: string): Promise<string>
}

export function quote(arg: string): string {
  return `'${arg.replaceAll("'", `'\\''`)}'`
}

function exited(child: ChildProcess, command: readonly string[], stderr = () => ''): Promise<void> {
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (status) => {
      if (status === 0) resolve()
      else reject(new Error(`${command.join(' ')} failed with ${String(status)}: ${stderr()}`))
    })
  })
}

async function captured(program: string, args: readonly string[], input?: string): Promise<{ stdout: string; stderr: string }> {
  const child = spawn(program, args)
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  await allSucceeded([exited(child, [program, ...args], () => stderr), pipeline(Readable.from(input === undefined ? [] : [input]), child.stdin)])
  return { stdout, stderr }
}

export async function run(program: string, args: readonly string[], input?: string): Promise<string> {
  return (await captured(program, args, input)).stdout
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
  logs: async (container, since) => {
    const { stdout, stderr } = await captured('docker', logsCommand(container, since))
    return stdout + stderr
  },
}

export function overSsh(server: string): Host {
  const remote = (args: readonly string[]) => [server, ['docker', ...args].map(quote).join(' ')]
  return {
    local: false,
    docker: (args, input) => run('ssh', remote(args), input),
    logs: (container, since) => run('ssh', [server, `${['docker', ...logsCommand(container, since)].map(quote).join(' ')} 2>&1`]),
  }
}
