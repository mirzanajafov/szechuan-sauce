import { parseArgs } from 'node:util'
import { type Fleet, swarmLeadRefusal } from './bots.ts'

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

export function fleetOf(value: string | undefined, swarmLead: string | undefined, usage: string): Fleet | undefined {
  if (value === undefined) {
    if (swarmLead !== undefined) throw new Error(usage)
    return undefined
  }
  const [addresses, mode, ...rest] = value.split(':')
  if (rest.length > 0 || (mode !== undefined && mode !== 'signup')) throw new Error(usage)
  return { addresses: positive(addresses, usage), signsUp: mode === 'signup', swarmLeadMs: swarmLead === undefined ? 0 : leadOf(swarmLead, usage) }
}

function leadOf(value: string, usage: string): number {
  const leadMs = positive(value, usage)
  if (swarmLeadRefusal(leadMs) !== undefined) throw new Error(usage)
  return leadMs
}

export interface DropOptions {
  fleet: Fleet | undefined
  earlyShare: number
}

export function dropOptions(args: readonly string[], room: boolean, usage: string): DropOptions {
  const { values } = parsedOptions(args, usage)
  const early = values['early-share']
  const swarmLead = values['swarm-lead-ms']
  if ((early !== undefined) !== room || (room && swarmLead !== undefined)) throw new Error(usage)
  return { fleet: fleetOf(values.fleet, swarmLead, usage), earlyShare: early === undefined ? 0 : share(early, usage) }
}

function parsedOptions(args: readonly string[], usage: string) {
  try {
    return parseArgs({ args: [...args], options: { fleet: { type: 'string' }, 'swarm-lead-ms': { type: 'string' }, 'early-share': { type: 'string' } } })
  } catch (error) {
    throw new Error(usage, { cause: error })
  }
}
