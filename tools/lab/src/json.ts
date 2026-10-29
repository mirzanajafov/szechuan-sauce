export function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && name in value ? Object.fromEntries(Object.entries(value))[name] : undefined
}

export function numberIn(value: unknown, ...path: string[]): number {
  const found = path.reduce(field, value)
  if (typeof found !== 'number') throw new Error(`no number at ${path.join('.')}`)
  return found
}
