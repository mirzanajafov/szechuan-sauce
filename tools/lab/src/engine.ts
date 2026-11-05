import { request } from 'node:http'
import { laptop } from './host.ts'
import { stringIn } from './json.ts'

const callTimeoutMs = 10_000

export interface ContainerTimes {
  startedAt: number
  finishedAt: number
}

export interface Engine {
  kill(container: string): Promise<void>
  start(container: string): Promise<void>
  times(container: string): Promise<ContainerTimes>
}

export function pipeOf(endpoint: string): string {
  const path = /^npipe:\/\/(\/\/\.\/pipe\/[\w.-]+)$/.exec(endpoint)?.[1]
  if (!path) throw new Error(`the fault injector talks to Docker through a named pipe, and the Docker context points at ${endpoint}`)
  return path.replaceAll('/', '\\')
}

export function dockerTime(value: string): number {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?Z$/.exec(value)
  if (!match?.[1]) throw new Error(`Docker gave ${value} as a time`)
  return Date.parse(`${match[1]}Z`) + Number(match[2] ?? 0) * 1000
}

function call(pipe: string, method: 'GET' | 'POST', path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sent = request({ socketPath: pipe, method, path, timeout: callTimeoutMs }, (response) => {
      let body = ''
      response.setEncoding('utf8')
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

export async function localEngine(): Promise<Engine> {
  const pipe = pipeOf((await laptop.docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])).trim())
  const container = (name: string, action: string) => `/containers/${encodeURIComponent(name)}/${action}`
  return {
    kill: async (name) => {
      await call(pipe, 'POST', `${container(name, 'kill')}?signal=KILL`)
      await call(pipe, 'POST', `${container(name, 'wait')}?condition=not-running`)
    },
    start: async (name) => {
      await call(pipe, 'POST', container(name, 'start'))
    },
    times: async (name) => {
      const inspected: unknown = JSON.parse(await call(pipe, 'GET', container(name, 'json')))
      return { startedAt: dockerTime(stringIn(inspected, 'State', 'StartedAt')), finishedAt: dockerTime(stringIn(inspected, 'State', 'FinishedAt')) }
    },
  }
}
