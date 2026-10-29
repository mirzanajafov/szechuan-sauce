import { spawn } from 'node:child_process'

export interface Host {
  docker(args: readonly string[], input?: string): Promise<string>
}

export function quote(arg: string): string {
  return `'${arg.replaceAll("'", `'\\''`)}'`
}

export function run(program: string, args: readonly string[], input?: string): Promise<string> {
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
  docker: (args, input) => run('docker', args, input),
}

export function overSsh(server: string): Host {
  const remote = (args: readonly string[]) => [server, ['docker', ...args].map(quote).join(' ')]
  return {
    docker: (args, input) => run('ssh', remote(args), input),
  }
}
