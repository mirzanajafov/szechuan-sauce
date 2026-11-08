import { createServer } from 'node:http'
import { onTestFinished } from 'vitest'

export async function aFakeToxiproxy(
  answers: Record<string, [number, string]> = {},
  together?: { call: string; count: number },
): Promise<{ api: string; port: number; calls: string[] }> {
  const calls: string[] = []
  const waiting: (() => void)[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => (body += chunk))
    request.on('end', () => {
      const call = `${request.method ?? ''} ${request.url ?? ''}`
      calls.push(body === '' ? call : `${call} ${body}`)
      const [status, answer] = answers[call] ?? [200, '{}']
      const respond = () => {
        response.writeHead(status).end(answer)
      }
      if (call !== together?.call) {
        respond()
        return
      }
      waiting.push(respond)
      if (waiting.length < together.count) return
      for (const answerOne of waiting.splice(0)) answerOne()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      }),
  )
  const address = server.address()
  if (typeof address !== 'object' || address === null) throw new Error('the fake Toxiproxy got no port')
  return { api: `http://127.0.0.1:${String(address.port)}`, port: address.port, calls }
}
