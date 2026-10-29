import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process'

export interface Host {
  name: string
  docker(args: readonly string[], input?: string): Promise<string>
  stream(args: readonly string[]): ChildProcessWithoutNullStreams
}

export function quote(arg: string): string {
  return `'${arg.replaceAll("'", `'\\''`)}'`
}

export function run(program: string, args: readonly string[]): string {
  const result = spawnSync(program, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`${program} ${args.join(' ')} failed with ${String(result.status)}: ${result.stderr}`)
  return result.stdout
}

function runAsync(program: string, args: readonly string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    child.on('error', reject)
    child.on('close', (status) => {
      if (status === 0) resolve(stdout)
      else reject(new Error(`${program} ${args.join(' ')} failed with ${String(status)}: ${stderr}`))
    })
    child.stdin.end(input)
  })
}

export async function succeeds(attempt: () => Promise<unknown>): Promise<boolean> {
  try {
    await attempt()
    return true
  } catch {
    return false
  }
}

export const laptop: Host = {
  name: 'laptop',
  docker: (args, input) => runAsync('docker', args, input),
  stream: (args) => spawn('docker', args),
}

export function overSsh(server: string): Host {
  const remote = (args: readonly string[]) => [server, ['docker', ...args].map(quote).join(' ')]
  return {
    name: server,
    docker: (args, input) => runAsync('ssh', remote(args), input),
    stream: (args) => spawn('ssh', remote(args)),
  }
}
