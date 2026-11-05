import { fields } from '@szechuan/loadgen'

function valueAt(value: unknown, path: readonly string[]): unknown {
  return path.reduce((inside, name) => fields(inside)?.[name], value)
}

export function numberIn(value: unknown, ...path: string[]): number {
  const found = valueAt(value, path)
  if (typeof found !== 'number') throw new Error(`no number at ${path.join('.')}`)
  return found
}

export function keysIn(value: unknown, ...path: string[]): string[] {
  return Object.keys(fields(valueAt(value, path)) ?? {})
}

export function stringIn(value: unknown, ...path: string[]): string {
  const found = valueAt(value, path)
  if (typeof found !== 'string') throw new Error(`no string at ${path.join('.')}`)
  return found
}
