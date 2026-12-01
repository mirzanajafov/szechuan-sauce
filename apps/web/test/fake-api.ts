import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { listening } from './listening.ts'

export interface Received {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: string
}

export interface FakeApi {
  url: URL
  received: Received[]
  connections: number
}

export function answerJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

export async function fakeApi(answer: (received: Received, response: ServerResponse) => void): Promise<FakeApi> {
  const api: FakeApi = { url: new URL('http://127.0.0.1'), received: [], connections: 0 }
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      body += chunk
    })
    request.on('end', () => {
      const received = { method: request.method ?? '', url: request.url ?? '', headers: request.headers, body }
      api.received.push(received)
      answer(received, response)
    })
  })
  server.on('connection', () => {
    api.connections += 1
  })
  api.url = await listening(server)
  return api
}

export async function until(what: string, done: () => boolean, withinMs = 5000): Promise<void> {
  const deadline = Date.now() + withinMs
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`waited ${String(withinMs)} ms for ${what}`)
    await delay(10)
  }
}
