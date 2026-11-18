import { parseArgs } from 'node:util'
import type { Fleet } from './bots.ts'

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

export function share(value: string | undefined, usage: string): number {
  if (value === undefined || !/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(value)) throw new Error(usage)
  return Number(value)
}

export function fleetOf(value: string | undefined, usage: string): Fleet | undefined {
  if (value === undefined) return undefined
  const [addresses, mode, ...rest] = value.split(':')
  if (rest.length > 0 || (mode !== undefined && mode !== 'signup')) throw new Error(usage)
  return { addresses: positive(addresses, usage), signsUp: mode === 'signup' }
}

export interface DropOptions {
  fleet: Fleet | undefined
  earlyShare: number
}

export function dropOptions(args: readonly string[], room: boolean, usage: string): DropOptions {
  const { values } = parsedOptions(args, usage)
  const early = values['early-share']
  if ((early !== undefined) !== room) throw new Error(usage)
  return { fleet: fleetOf(values.fleet, usage), earlyShare: early === undefined ? 0 : share(early, usage) }
}

function parsedOptions(args: readonly string[], usage: string) {
  try {
    return parseArgs({ args: [...args], options: { fleet: { type: 'string' }, 'early-share': { type: 'string' } } })
  } catch (error) {
    throw new Error(usage, { cause: error })
  }
}
