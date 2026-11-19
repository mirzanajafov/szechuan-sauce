import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http'
import { admissionOf, edgeProxies } from './admission.ts'

const edgeHost = process.env.EDGE_PROXY_HOST
if (edgeHost === undefined || edgeHost === '') throw new Error('EDGE_PROXY_HOST is required: the name of the one proxy whose X-Forwarded-For web believes')
const publicPort = Number(process.env.PORT ?? '3160')
const nextPort = publicPort + 1
const proxies = edgeProxies(edgeHost)

process.env.PORT = String(nextPort)
process.env.HOSTNAME = '127.0.0.1'
const nextServer = new URL('../server.js', import.meta.url).href
await import(nextServer)

function forward(incoming: IncomingMessage, outgoing: ServerResponse, headers: IncomingMessage['headers']): void {
  const upstream = request({ host: '127.0.0.1', port: nextPort, method: incoming.method, path: incoming.url, headers }, (answer) => {
    outgoing.writeHead(answer.statusCode ?? 502, answer.headers)
    answer.pipe(outgoing)
  })
  upstream.on('error', () => {
    if (!outgoing.headersSent) outgoing.writeHead(502)
    outgoing.end()
  })
  outgoing.on('close', () => {
    upstream.destroy()
  })
  incoming.pipe(upstream)
}

createServer((incoming, outgoing) => {
  proxies().then(
    (known) => {
      const admission = admissionOf(incoming.socket.remoteAddress, known)
      if (admission === 'refused') {
        outgoing.writeHead(403).end()
        return
      }
      const headers =
        admission === 'proxy' ? incoming.headers : Object.fromEntries(Object.entries(incoming.headers).filter(([name]) => name !== 'x-forwarded-for'))
      forward(incoming, outgoing, headers)
    },
    () => {
      outgoing.writeHead(502).end()
    },
  )
}).listen(publicPort, '0.0.0.0')
