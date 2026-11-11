import { request } from 'node:http'
import type { Host } from './host.ts'
import { keysIn, numberIn, objectIn, stringIn } from './json.ts'
import { dockerTime } from './system.ts'

export const callTimeoutMs = 10_000

export interface ContainerInspection {
  labels: string[]
  restartCount: number
  startedAt: number
  finishedAt: number
  addresses: string[]
}

export interface Executed {
  exitCode: number
  output: string
}

export interface Engine {
  inspect(container: string): Promise<ContainerInspection>
  kill(container: string): Promise<void>
  start(container: string): Promise<void>
  stop(container: string): Promise<void>
  restart(container: string): Promise<void>
  exec(container: string, command: readonly string[]): Promise<Executed>
  logsSince(container: string, since: number): Promise<string>
}

export function pipeOf(endpoint: string): string {
  const path = /^npipe:\/\/(\/\/\.\/pipe\/[\w.-]+)$/.exec(endpoint)?.[1]
  if (!path) throw new Error(`the fault injector talks to Docker through a named pipe, and the Docker context points at ${endpoint}`)
  return path.replaceAll('/', '\\')
}

export function demultiplexed(stream: Buffer): string {
  const frames: Buffer[] = []
  let at = 0
  while (at + 8 <= stream.length) {
    const size = stream.readUInt32BE(at + 4)
    frames.push(stream.subarray(at + 8, at + 8 + size))
    at += 8 + size
  }
  return Buffer.concat(frames).toString('utf8')
}

function call(pipe: string, method: 'GET' | 'POST', path: string, body?: object): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const payload = body && JSON.stringify(body)
    const headers = payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    const sent = request({ socketPath: pipe, method, path, headers, timeout: callTimeoutMs }, (response) => {
      const chunks: Buffer[] = []
      response.on('error', reject)
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => {
        const status = response.statusCode ?? 0
        const answer = Buffer.concat(chunks)
        if (status >= 200 && status < 300) resolve(answer)
        else reject(new Error(`Docker answered ${method} ${path} with ${String(status)}: ${answer.toString('utf8').trim()}`))
      })
    })
    sent.on('timeout', () => {
      sent.destroy(new Error(`Docker did not answer ${method} ${path} within ${String(callTimeoutMs / 1000)} s`))
    })
    sent.on('error', reject)
    sent.end(payload)
  })
}

const json = async (answer: Promise<Buffer>): Promise<unknown> => JSON.parse((await answer).toString('utf8'))

export async function localEngine(host: Host): Promise<Engine> {
  if (!host.local) throw new Error("a fault run needs this machine's Docker, which the injector reaches through its named pipe")
  const pipe = pipeOf((await host.docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])).trim())
  const container = (name: string, action: string) => `/containers/${encodeURIComponent(name)}/${action}`
  return {
    kill: async (name) => {
      await call(pipe, 'POST', `${container(name, 'kill')}?signal=KILL`)
      await call(pipe, 'POST', `${container(name, 'wait')}?condition=not-running`)
    },
    start: async (name) => {
      await call(pipe, 'POST', container(name, 'start'))
    },
    stop: async (name) => {
      await call(pipe, 'POST', `${container(name, 'stop')}?t=10`)
    },
    restart: async (name) => {
      await call(pipe, 'POST', `${container(name, 'restart')}?t=10`)
    },
    exec: async (name, command) => {
      const id = stringIn(await json(call(pipe, 'POST', container(name, 'exec'), { AttachStdout: true, AttachStderr: true, Tty: true, Cmd: command })), 'Id')
      const output = (await call(pipe, 'POST', `/exec/${id}/start`, { Detach: false, Tty: true })).toString('utf8')
      return { exitCode: numberIn(await json(call(pipe, 'GET', `/exec/${id}/json`)), 'ExitCode'), output }
    },
    logsSince: async (name, since) =>
      demultiplexed(await call(pipe, 'GET', `${container(name, 'logs')}?stdout=true&stderr=true&since=${(since / 1000).toFixed(3)}`)),
    inspect: async (name) => {
      const inspected = await json(call(pipe, 'GET', container(name, 'json')))
      return {
        labels: keysIn(inspected, 'Config', 'Labels'),
        restartCount: numberIn(inspected, 'RestartCount'),
        startedAt: dockerTime(stringIn(inspected, 'State', 'StartedAt')),
        finishedAt: dockerTime(stringIn(inspected, 'State', 'FinishedAt')),
        addresses: Object.values(objectIn(inspected, 'NetworkSettings', 'Networks'))
          .map((network) => stringIn(network, 'IPAddress'))
          .filter((address) => address !== ''),
      }
    },
  }
}
