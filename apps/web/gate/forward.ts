import { type IncomingHttpHeaders, type IncomingMessage, request, type ServerResponse } from 'node:http'
import { pipeline } from 'node:stream'

const hopByHop = new Set([
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'transfer-encoding',
])

function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const named = new Set((headers.connection ?? '').split(',').map((name) => name.trim().toLowerCase()))
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hopByHop.has(name) && !named.has(name)))
}

export function forward(incoming: IncomingMessage, outgoing: ServerResponse, headers: IncomingHttpHeaders, port: number): void {
  const forwarded = endToEnd(headers)
  if (headers['transfer-encoding'] !== undefined) forwarded['transfer-encoding'] = 'chunked'
  const upstream = request({ host: '127.0.0.1', port, method: incoming.method, path: incoming.url, headers: forwarded }, (answer) => {
    outgoing.writeHead(answer.statusCode ?? 502, endToEnd(answer.headers))
    pipeline(answer, outgoing, () => undefined)
  })
  upstream.on('error', () => {
    if (outgoing.headersSent) outgoing.destroy()
    else outgoing.writeHead(502).end()
  })
  outgoing.on('close', () => {
    incoming.unpipe(upstream)
    incoming.resume()
    upstream.destroy()
  })
  incoming.pipe(upstream)
}
