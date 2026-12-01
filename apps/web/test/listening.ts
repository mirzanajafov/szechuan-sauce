import type { Server } from 'node:http'
import { onTestFinished } from 'vitest'

export async function listening(server: Server): Promise<URL> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => {
          resolve()
        })
      }),
  )
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the test server has no port')
  return new URL(`http://127.0.0.1:${String(address.port)}`)
}
