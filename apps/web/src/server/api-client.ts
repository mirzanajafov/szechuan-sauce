import { Pool } from 'undici'
import { loadWebConfig } from './config.ts'

export const connectionsToTheApi = 256
const connectTimeoutMs = 3000
const answerWaitMs = 5000
const busy = { outcome: 'busy', retryAfterMs: 1000 } as const
const unreachable = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
])

export interface ApiAnswer {
  status: number
  body: unknown
}

interface Sending {
  address?: string | undefined
  headers?: Record<string, string>
  body?: unknown
}

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

export class ApiClient {
  private readonly pool: Pool

  constructor(origin: URL, connections = connectionsToTheApi) {
    this.pool = new Pool(origin.origin, {
      connections,
      connectTimeout: connectTimeoutMs,
      headersTimeout: answerWaitMs,
      bodyTimeout: answerWaitMs,
    })
  }

  async send(method: 'GET' | 'POST', path: string, { address, headers: extra = {}, body }: Sending = {}): Promise<ApiAnswer> {
    const headers: Record<string, string> = {
      ...extra,
      ...(address !== undefined && { 'x-forwarded-for': address }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
    }
    try {
      const response = await this.pool.request({ method, path, headers, ...(body !== undefined && { body: JSON.stringify(body) }) })
      return { status: response.statusCode, body: await response.body.json() }
    } catch (error) {
      const code = codeOf(error)
      if (code === undefined || !unreachable.has(code)) throw error
      return { status: 503, body: busy }
    }
  }

  close(): Promise<void> {
    return this.pool.close()
  }
}

let client: ApiClient | undefined

export function apiClient(): ApiClient {
  client ??= new ApiClient(loadWebConfig(process.env).apiUrl)
  return client
}
