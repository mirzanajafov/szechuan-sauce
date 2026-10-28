import { Pool } from 'undici'
import { now } from './clock.ts'

export interface Exchange {
  method: 'GET' | 'POST'
  path: string
  headers: Record<string, string>
}

export interface Answered {
  kind: 'answered'
  status: number
  body: unknown
  leftQueueAt: number
  endedAt: number
}

interface Failed {
  kind: 'failed'
  leftQueueAt: number
  endedAt: number
}

export type Delivery = Answered | Failed | { kind: 'dropped'; endedAt: number } | { kind: 'timed_out'; leftQueueAt: number; endedAt: number }

type Attempt = Answered | Failed | 'refused'

interface Instance {
  pool: Pool
  inFlight: number
  waiting: (() => void)[]
}

const connectTimeoutMs = 3000

const cannotConnect = new Set(['ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'])

export class ProxyLayer {
  private readonly instances: Instance[]
  private readonly connections: number
  private turn = 0

  constructor(origins: readonly string[], connections: number) {
    this.connections = connections
    this.instances = origins.map((origin) => ({ pool: new Pool(origin, { connections, connectTimeout: connectTimeoutMs }), inFlight: 0, waiting: [] }))
  }

  async send(exchange: Exchange, deadline: number, onLate: (late: Answered) => void): Promise<Delivery> {
    const first = this.turn
    this.turn = (this.turn + 1) % this.instances.length
    for (let tried = 0; tried < this.instances.length; tried += 1) {
      const instance = this.instances[(first + tried) % this.instances.length]
      const delivery = instance && (await this.sendTo(instance, exchange, deadline, onLate))
      if (delivery && delivery !== 'refused') return delivery
    }
    return { kind: 'failed', leftQueueAt: now(), endedAt: now() }
  }

  async close(): Promise<void> {
    await Promise.all(this.instances.map((instance) => instance.pool.close()))
  }

  private async sendTo(instance: Instance, exchange: Exchange, deadline: number, onLate: (late: Answered) => void): Promise<Delivery | 'refused'> {
    if (now() >= deadline || !(await this.acquire(instance, deadline))) return { kind: 'dropped', endedAt: now() }
    const leftQueueAt = now()
    const attempt = this.attempt(instance, exchange, leftQueueAt).finally(() => {
      this.release(instance)
    })
    let timer: NodeJS.Timeout | undefined
    const deadlinePassed = new Promise<'timed_out'>((resolve) => {
      timer = setTimeout(
        () => {
          resolve('timed_out')
        },
        Math.max(0, deadline - leftQueueAt),
      )
    })
    const first = await Promise.race([attempt, deadlinePassed])
    clearTimeout(timer)
    if (first !== 'timed_out') return first
    void attempt.then((late) => {
      if (late !== 'refused' && late.kind === 'answered') onLate(late)
    })
    return { kind: 'timed_out', leftQueueAt, endedAt: now() }
  }

  private async attempt(instance: Instance, exchange: Exchange, leftQueueAt: number): Promise<Attempt> {
    try {
      const response = await instance.pool.request({ method: exchange.method, path: exchange.path, headers: exchange.headers })
      const text = await response.body.text()
      return { kind: 'answered', status: response.statusCode, body: parseBody(text), leftQueueAt, endedAt: now() }
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      if (typeof code === 'string' && cannotConnect.has(code)) return 'refused'
      return { kind: 'failed', leftQueueAt, endedAt: now() }
    }
  }

  private async acquire(instance: Instance, deadline: number): Promise<boolean> {
    if (instance.inFlight < this.connections) {
      instance.inFlight += 1
      return true
    }
    return new Promise<boolean>((resolve) => {
      const grant = (): void => {
        clearTimeout(timer)
        instance.inFlight += 1
        resolve(true)
      }
      const timer = setTimeout(
        () => {
          instance.waiting.splice(instance.waiting.indexOf(grant), 1)
          resolve(false)
        },
        Math.max(0, deadline - now()),
      )
      instance.waiting.push(grant)
    })
  }

  private release(instance: Instance): void {
    instance.inFlight -= 1
    instance.waiting.shift()?.()
  }
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
