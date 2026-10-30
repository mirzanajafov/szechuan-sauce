import { createServer } from 'node:net'

const lockPort = 3159

export async function holdingLab<T>(work: () => Promise<T>): Promise<T> {
  const lock = createServer()
  await new Promise<void>((resolve, reject) => {
    lock.once('error', (error) => {
      const taken = 'code' in error && error.code === 'EADDRINUSE'
      const reason = taken ? 'taken, by another lab command or another program, and starting now could remove its containers' : 'the lab lock could not be held'
      reject(new Error(`127.0.0.1:${String(lockPort)}: ${reason}`, { cause: error }))
    })
    lock.listen(lockPort, '127.0.0.1', resolve)
  })
  lock.maxConnections = 0
  lock.unref()
  try {
    return await work()
  } finally {
    lock.close()
  }
}
