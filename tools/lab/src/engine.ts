import { request } from 'node:http'
import type { Host } from './host.ts'
import { keysIn, numberIn, stringIn } from './json.ts'
import { dockerTime } from './system.ts'

export const callTimeoutMs = 10_000

export interface ContainerTimes {
  startedAt: number
  finishedAt: number
}

export interface ContainerIdentity {
  labels: string[]
  restartCount: number
}

export interface Engine {
  identity(container: string): Promise<ContainerIdentity>
  kill(container: string): Promise<void>
  start(container: string): Promise<void>
  times(container: string): Promise<ContainerTimes>
}

export function pipeOf(endpoint: string): string {
  const path = /^npipe:\/\/(\/\/\.\/pipe\/[\w.-]+)$/.exec(endpoint)?.[1]
  if (!path) throw new Error(`the fault injector talks to Docker through a named pipe, and the Docker context points at ${endpoint}`)
  return path.replaceAll('/', '\\')
}

function call(pipe: string, method: 'GET' | 'POST', path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sent = request({ socketPath: pipe, method, path, timeout: callTimeoutMs }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('error', reject)
      response.on('data', (chunk: string) => (body += chunk))
      response.on('end', () => {
        const status = response.statusCode ?? 0
        if (status >= 200 && status < 300) resolve(body)
        else reject(new Error(`Docker answered ${method} ${path} with ${String(status)}: ${body.trim()}`))
      })
    })
    sent.on('timeout', () => {
      sent.destroy(new Error(`Docker did not answer ${method} ${path} within ${String(callTimeoutMs / 1000)} s`))
    })
    sent.on('error', reject)
    sent.end()
  })
}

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
    identity: async (name) => {
      const inspected: unknown = JSON.parse(await call(pipe, 'GET', container(name, 'json')))
      return { labels: keysIn(inspected, 'Config', 'Labels'), restartCount: numberIn(inspected, 'RestartCount') }
    },
    times: async (name) => {
      const inspected: unknown = JSON.parse(await call(pipe, 'GET', container(name, 'json')))
      return { startedAt: dockerTime(stringIn(inspected, 'State', 'StartedAt')), finishedAt: dockerTime(stringIn(inspected, 'State', 'FinishedAt')) }
    },
  }
}
