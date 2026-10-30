import { fields } from '@szechuan/loadgen'

export function numberIn(value: unknown, ...path: string[]): number {
  const found = path.reduce((inside, name) => fields(inside)?.[name], value)
  if (typeof found !== 'number') throw new Error(`no number at ${path.join('.')}`)
  return found
}
