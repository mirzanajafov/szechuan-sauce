import { defaultDifficulty } from '@szechuan/pow'

const bitsParameter = /^([1-9]|1\d|2[0-8])$/

export const difficultyOf = (bits: string | string[] | undefined): number =>
  typeof bits === 'string' && bitsParameter.test(bits) ? Number(bits) : defaultDifficulty
