export interface Shard {
  index: number
  of: number
}

export function positive(value: string | undefined, usage: string): number {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) throw new Error(usage)
  return Number(value)
}

export function shardOf(value: string | undefined, usage: string): Shard {
  const match = /^(\d+)\/([1-9]\d*)$/.exec(value ?? '')
  const index = Number(match?.[1])
  const of = Number(match?.[2])
  if (!match || index >= of) throw new Error(usage)
  return { index, of }
}
