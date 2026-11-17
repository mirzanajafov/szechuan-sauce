import { explainedBySteps } from '../clock-steps.ts'
import { booleanIn, listIn, numberIn, numberOrNullIn, stringIn, stringOrNullIn } from '../json.ts'
import { judgedVerdict, type Plan, type Run, wrongBecause } from '../runs.ts'
import { type Kind, kindOf } from './plan.ts'

export interface LineVerdict {
  violations: number
  explainedByClockSteps: number
  maxOversell: number
  unsold: number
  stuck: number | null
  unknownOutcomes: number | null
}

export interface CampaignLine {
  index: number
  runSeed: number
  kind: Kind
  faultAtMs: number[]
  database: string
  verdict: LineVerdict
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

export function judgedLine(plan: Plan, run: Pick<Run, 'verdict' | 'wallClock' | 'refusedWrites'>): Pick<CampaignLine, 'verdict' | 'wrong'> {
  const { violations, maxOversell, unsold, stuck, unknownOutcomes } = run.verdict
  const explainedByClockSteps = explainedBySteps(run.verdict, run.wallClock.steps).length
  return {
    verdict: { violations: violations.length, explainedByClockSteps, maxOversell, unsold, stuck, unknownOutcomes },
    wrong: wrongBecause(judgedVerdict(plan, run)),
  }
}

export const isFinding = ({ wrong }: Pick<CampaignLine, 'wrong'>): boolean => wrong.length > 0

function each<T>(value: unknown, name: string, kind: string, is: (item: unknown) => item is T): T[] {
  return listIn(value, name).map((item) => {
    if (!is(item)) throw new Error(`${name} holds something that isn't ${kind}`)
    return item
  })
}

const isString = (item: unknown): item is string => typeof item === 'string'
const isNumber = (item: unknown): item is number => typeof item === 'number'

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
      explainedByClockSteps: numberIn(value, 'verdict', 'explainedByClockSteps'),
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
  return { startedAt: stringIn(value, 'startedAt'), endedAt: stringOrNullIn(value, 'endedAt'), because: each(value, 'because', 'a string', isString) }
}

function thrownFrom(value: unknown): Thrown {
  return { index: numberIn(value, 'index'), at: stringIn(value, 'at'), error: stringIn(value, 'error'), runsAgain: booleanIn(value, 'runsAgain') }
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
