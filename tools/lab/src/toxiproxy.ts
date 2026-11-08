import { callTimeoutMs } from './engine.ts'
import { stringIn } from './json.ts'
import { allSucceeded } from './settle.ts'

export const latencyMs = 5
export const jitterMs = 1
const streams = ['upstream', 'downstream']
const toxicOf = (stream: string) => `latency-${stream}`
export const latencyToxics = streams.map(toxicOf)
const proxy = 'postgres'

export interface Link {
  url: string
  slow(): Promise<void>
  restore(): Promise<void>
  toxics(): Promise<string[]>
}

async function call(api: string, method: 'GET' | 'POST', path: string, body?: object): Promise<string> {
  const response = await fetch(`${api}${path}`, {
    method,
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(callTimeoutMs),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`Toxiproxy answered ${method} ${path} with ${String(response.status)}: ${text.trim()}`)
  return text
}

export async function toxiproxyVersion(api: string): Promise<string> {
  return stringIn(JSON.parse(await call(api, 'GET', '/version')), 'version')
}

export async function createPostgresProxy(api: string, upstream: string): Promise<void> {
  await call(api, 'POST', '/proxies', { name: proxy, listen: '0.0.0.0:5432', upstream })
}

export function toxiproxyLink(api: string, url: string): Link {
  const toxic = (stream: string) => ({ name: toxicOf(stream), type: 'latency', stream, toxicity: 1, attributes: { latency: latencyMs, jitter: jitterMs } })
  return {
    url,
    slow: () => allSucceeded(streams.map((stream) => call(api, 'POST', `/proxies/${proxy}/toxics`, toxic(stream)))),
    restore: async () => {
      await call(api, 'POST', '/reset')
    },
    toxics: async () => {
      const listed: unknown = JSON.parse(await call(api, 'GET', `/proxies/${proxy}/toxics`))
      if (!Array.isArray(listed)) throw new Error(`Toxiproxy listed the toxics of ${proxy} as ${JSON.stringify(listed)}`)
      return listed.map((found: unknown) => stringIn(found, 'name'))
    },
  }
}
