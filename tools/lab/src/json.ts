import { fields } from '@szechuan/contracts'

function valueAt(value: unknown, path: readonly string[]): unknown {
  return path.reduce((inside, name) => fields(inside)?.[name], value)
}

export function numberIn(value: unknown, ...path: string[]): number {
  const found = valueAt(value, path)
  if (typeof found !== 'number') throw new Error(`no number at ${path.join('.')}`)
  return found
}

export function objectIn(value: unknown, ...path: string[]): Record<string, unknown> {
  const found = fields(valueAt(value, path))
  if (!found) throw new Error(`no object at ${path.join('.')}`)
  return found
}

export function keysIn(value: unknown, ...path: string[]): string[] {
  return Object.keys(objectIn(value, ...path))
}

export function stringIn(value: unknown, ...path: string[]): string {
  const found = valueAt(value, path)
  if (typeof found !== 'string') throw new Error(`no string at ${path.join('.')}`)
  return found
}

export function numberOrNullIn(value: unknown, ...path: string[]): number | null {
  const found = valueAt(value, path)
  if (found !== null && typeof found !== 'number') throw new Error(`no number or null at ${path.join('.')}`)
  return found
}

export function stringOrNullIn(value: unknown, ...path: string[]): string | null {
  const found = valueAt(value, path)
  if (found !== null && typeof found !== 'string') throw new Error(`no string or null at ${path.join('.')}`)
  return found
}

export function booleanIn(value: unknown, ...path: string[]): boolean {
  const found = valueAt(value, path)
  if (typeof found !== 'boolean') throw new Error(`no boolean at ${path.join('.')}`)
  return found
}

export function listIn(value: unknown, ...path: string[]): unknown[] {
  const found = valueAt(value, path)
  if (!Array.isArray(found)) throw new Error(`no list at ${path.join('.')}`)
  return found
}

export function stringsIn(value: unknown, ...path: string[]): string[] {
  return listIn(value, ...path).map((item) => {
    if (typeof item !== 'string') throw new Error(`a list at ${path.join('.')} holds something that isn't a string`)
    return item
  })
}

export function numbersIn(value: unknown, ...path: string[]): number[] {
  return listIn(value, ...path).map((item) => {
    if (typeof item !== 'number') throw new Error(`a list at ${path.join('.')} holds something that isn't a number`)
    return item
  })
}
