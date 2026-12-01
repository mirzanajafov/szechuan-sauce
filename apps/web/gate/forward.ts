import { type IncomingHttpHeaders, type IncomingMessage, request, type ServerResponse } from 'node:http'
import { pipeline } from 'node:stream'

export function forward(incoming: IncomingMessage, outgoing: ServerResponse, headers: IncomingHttpHeaders, port: number): void {
  const upstream = request({ host: '127.0.0.1', port, method: incoming.method, path: incoming.url, headers }, (answer) => {
    outgoing.writeHead(answer.statusCode ?? 502, answer.headers)
    pipeline(answer, outgoing, () => undefined)
  })
  upstream.on('error', () => {
    incoming.unpipe(upstream)
    if (outgoing.headersSent) outgoing.destroy()
    else outgoing.writeHead(502, { connection: 'close' }).end()
  })
  outgoing.on('close', () => {
    upstream.destroy()
  })
  incoming.pipe(upstream)
}
