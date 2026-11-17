import { fields } from '@szechuan/loadgen'
import { numberIn, stringIn } from '../json.ts'
import { type Kind, kindOf } from './plan.ts'

export interface CampaignLine {
  index: number
  runSeed: number
  kind: Kind
  faultAtMs: number[]
  database: string
  verdict: { violations: number; maxOversell: number; unsold: number; stuck: number | null; unknownOutcomes: number | null }
  wrong: string[]
  problems: string[]
  paths: string[]
}

export interface Pause {
  startedAt: string
  endedAt: string | null
  because: string[]
}

export interface Thrown {
  index: number
  at: string
  error: string
  runsAgain: boolean
}

export interface CampaignRecord {
  seed: number
  commit: string
  lines: CampaignLine[]
  pauses: Pause[]
  throws: Thrown[]
}

export const newRecord = (seed: number, commit: string): CampaignRecord => ({ seed, commit, lines: [], pauses: [], throws: [] })

export const isFinding = ({ wrong, verdict }: CampaignLine): boolean => wrong.length > 0 || verdict.violations > 0

function listIn(value: unknown, name: string): unknown[] {
  const found = fields(value)?.[name]
  if (!Array.isArray(found)) throw new Error(`no list at ${name}`)
  return found
}

function each<T>(value: unknown, name: string, kind: string, is: (item: unknown) => item is T): T[] {
  return listIn(value, name).map((item) => {
    if (!is(item)) throw new Error(`${name} holds something that isn't ${kind}`)
    return item
  })
}

const isString = (item: unknown): item is string => typeof item === 'string'
const isNumber = (item: unknown): item is number => typeof item === 'number'

function numberOrNullIn(value: unknown, ...path: string[]): number | null {
  const found = path.reduce((inside, name) => fields(inside)?.[name], value)
  if (found !== null && typeof found !== 'number') throw new Error(`no number or null at ${path.join('.')}`)
  return found
}

function lineFrom(value: unknown): CampaignLine {
  const index = numberIn(value, 'index')
  return {
    index,
    runSeed: numberIn(value, 'runSeed'),
    kind: kindOf(index),
    faultAtMs: each(value, 'faultAtMs', 'a number', isNumber),
    database: stringIn(value, 'database'),
    verdict: {
      violations: numberIn(value, 'verdict', 'violations'),
      maxOversell: numberIn(value, 'verdict', 'maxOversell'),
      unsold: numberIn(value, 'verdict', 'unsold'),
      stuck: numberOrNullIn(value, 'verdict', 'stuck'),
      unknownOutcomes: numberOrNullIn(value, 'verdict', 'unknownOutcomes'),
    },
    wrong: each(value, 'wrong', 'a string', isString),
    problems: each(value, 'problems', 'a string', isString),
    paths: each(value, 'paths', 'a string', isString),
  }
}

function pauseFrom(value: unknown): Pause {
  const endedAt = fields(value)?.endedAt
  if (endedAt !== null && typeof endedAt !== 'string') throw new Error('a pause has no end time or null')
  return { startedAt: stringIn(value, 'startedAt'), endedAt, because: each(value, 'because', 'a string', isString) }
}

function thrownFrom(value: unknown): Thrown {
  const runsAgain = fields(value)?.runsAgain
  if (typeof runsAgain !== 'boolean') throw new Error('a throw lacks whether its run ran again')
  return { index: numberIn(value, 'index'), at: stringIn(value, 'at'), error: stringIn(value, 'error'), runsAgain }
}

export function recordFrom(value: unknown): CampaignRecord {
  return {
    seed: numberIn(value, 'seed'),
    commit: stringIn(value, 'commit'),
    lines: listIn(value, 'lines').map(lineFrom),
    pauses: listIn(value, 'pauses').map(pauseFrom),
    throws: listIn(value, 'throws').map(thrownFrom),
  }
}

export function nextIndex({ commit: ranAt, lines }: CampaignRecord, commit: string): number {
  if (ranAt !== commit) throw new Error(`the campaign ran at ${ranAt} and the lab is at ${commit}, so it doesn't resume here`)
  const finding = lines.find(isFinding)
  if (finding) throw new Error(`the campaign stopped at run ${String(finding.index)}, a finding, so it doesn't resume`)
  const outOfOrder = lines.findIndex(({ index }, position) => index !== position)
  if (outOfOrder >= 0) throw new Error(`the campaign's record has run ${String(lines[outOfOrder]?.index)} where run ${String(outOfOrder)} belongs`)
  return lines.length
}
