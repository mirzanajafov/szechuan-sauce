import { createServer } from 'node:net'

export function lockOn(port: number): <T>(work: () => Promise<T>) => Promise<T> {
  return async function holding<T>(work: () => Promise<T>): Promise<T> {
    const lock = createServer()
    lock.maxConnections = 0
    await new Promise<void>((resolve, reject) => {
      lock.once('error', (error) => {
        const taken = 'code' in error && error.code === 'EADDRINUSE'
        const reason = taken
          ? 'taken, by another lab command or another program, and starting now could remove its containers'
          : 'the lab lock could not be held'
        reject(new Error(`127.0.0.1:${String(port)}: ${reason}`, { cause: error }))
      })
      lock.listen(port, '127.0.0.1', resolve)
    })
    lock.unref()
    try {
      return await work()
    } finally {
      lock.close()
    }
  }
}

export const holdingLab = lockOn(3159)
