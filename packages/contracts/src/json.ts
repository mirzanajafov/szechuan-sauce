export function fields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : undefined
}

export function oneOf<T extends string>(allowed: Record<T, true>, value: unknown): value is T {
  return typeof value === 'string' && Object.hasOwn(allowed, value)
}
