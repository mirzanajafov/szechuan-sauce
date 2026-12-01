import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { EdgeProxy } from './admission.ts'
import { forward } from './forward.ts'

const edgeHost = process.env.EDGE_PROXY_HOST
if (edgeHost === undefined || edgeHost === '') throw new Error('EDGE_PROXY_HOST is required: the name of the one proxy whose X-Forwarded-For web believes')
const publicPort = Number(process.env.PORT ?? '3160')
const nextPort = publicPort + 1
const lookupEveryMs = 5000

const edge = new EdgeProxy(edgeHost)
const lookUp = async (): Promise<void> => {
  await edge.lookUp()
  setTimeout(() => {
    void lookUp()
  }, lookupEveryMs)
}
await lookUp()

process.env.PORT = String(nextPort)
process.env.HOSTNAME = '127.0.0.1'
const nextServer = new URL('../server.js', import.meta.url).href
await import(nextServer)

async function serve(incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
  const admission = await edge.admissionOf(incoming.socket.remoteAddress)
  if (admission === 'refused') {
    outgoing.writeHead(403).end()
    return
  }
  const headers = admission === 'proxy' ? incoming.headers : Object.fromEntries(Object.entries(incoming.headers).filter(([name]) => name !== 'x-forwarded-for'))
  forward(incoming, outgoing, headers, nextPort)
}

createServer((incoming, outgoing) => {
  void serve(incoming, outgoing)
}).listen(publicPort, '0.0.0.0')
