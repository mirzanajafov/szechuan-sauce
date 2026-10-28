const epochSize = 1n << 32n
const halfEpoch = 1n << 31n

export function visibleIn(snapshot: string): (xid: string) => boolean {
  const [xmin, xmax, running = ''] = snapshot.split(':')
  if (xmin === undefined || xmax === undefined) throw new Error(`not a snapshot: ${snapshot}`)
  const oldestRunning = BigInt(xmin)
  const firstUnassigned = BigInt(xmax)
  const inProgress = new Set(running.split(',').filter(Boolean).map(BigInt))
  return (xid) => {
    const full = widen(BigInt(xid), firstUnassigned)
    return full < oldestRunning || (full < firstUnassigned && !inProgress.has(full))
  }
}

function widen(xid: bigint, near: bigint): bigint {
  const full = (near / epochSize) * epochSize + xid
  if (full > near + halfEpoch) return full - epochSize
  if (full < near - halfEpoch) return full + epochSize
  return full
}
