import { defaultDifficulty, hardestDifficulty } from '@szechuan/pow'

const defaultCount = 20
const mostCount = 500

function wholeNumberIn(raw: string | string[] | undefined, least: number, most: number): number | undefined {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return undefined
  const value = Number(raw)
  return value >= least && value <= most ? value : undefined
}

export const difficultyOf = (bits: string | string[] | undefined): number => wholeNumberIn(bits, 1, hardestDifficulty) ?? defaultDifficulty

export const countOf = (n: string | string[] | undefined): number => wholeNumberIn(n, 1, mostCount) ?? defaultCount
