import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import type { Admission } from './admission.ts'
import { forward } from './forward.ts'

export type Admit = (peer: string | undefined) => Promise<Admission>

async function serve(admit: Admit, nextPort: number, incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
  const admission = await admit(incoming.socket.remoteAddress)
  if (admission === 'refused') {
    outgoing.writeHead(403).end()
    return
  }
  const headers = admission === 'proxy' ? incoming.headers : Object.fromEntries(Object.entries(incoming.headers).filter(([name]) => name !== 'x-forwarded-for'))
  forward(incoming, outgoing, headers, nextPort)
}

export function gate(admit: Admit, nextPort: number): RequestListener {
  return (incoming, outgoing) => {
    void serve(admit, nextPort, incoming, outgoing)
  }
}
