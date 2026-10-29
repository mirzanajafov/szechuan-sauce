import { type ChildProcess, spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export interface Host {
  docker(args: readonly string[], input?: string): Promise<string>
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

async function allSucceeded(steps: readonly Promise<unknown>[]): Promise<void> {
  const failures = (await Promise.allSettled(steps)).flatMap((step): unknown[] => (step.status === 'rejected' ? [step.reason] : []))
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, failures.map(String).join('\n'))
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

export async function pipe(source: readonly string[], sink: readonly string[]): Promise<void> {
  const [sourceProgram = '', ...sourceArgs] = source
  const [sinkProgram = '', ...sinkArgs] = sink
  const from = spawn(sourceProgram, sourceArgs, { stdio: ['ignore', 'pipe', 'inherit'] })
  const to = spawn(sinkProgram, sinkArgs, { stdio: ['pipe', 'ignore', 'inherit'] })
  await allSucceeded([exited(from, source), exited(to, sink), pipeline(from.stdout, to.stdin)])
}

export const laptop: Host = {
  docker: (args, input) => run('docker', args, input),
}

export function overSsh(server: string): Host {
  const remote = (args: readonly string[]) => [server, ['docker', ...args].map(quote).join(' ')]
  return {
    docker: (args, input) => run('ssh', remote(args), input),
  }
}
