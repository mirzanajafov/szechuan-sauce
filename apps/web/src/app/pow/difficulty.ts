import { defaultDifficulty } from '@szechuan/pow'

const bitsParameter = /^([1-9]|[12]\d|3[0-2])$/

export const difficultyOf = (bits: string | string[] | undefined): number =>
  typeof bits === 'string' && bitsParameter.test(bits) ? Number(bits) : defaultDifficulty
