import { createServer } from 'node:http'
import { EdgeProxy } from './admission.ts'
import { gate } from './gate.ts'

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

createServer(gate((peer) => edge.admissionOf(peer), nextPort)).listen(publicPort, '0.0.0.0')
