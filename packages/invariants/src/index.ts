export { checkRun, checkSettled, createChangeSlot, dropChangeSlot, type RunToCheck, type SettledDrop, type Verdict } from './check-run.ts'
export { type Contender, earlierLoserShare, pairInversionRate } from './fairness.ts'
export { longestGap } from './gaps.ts'
export type { Approach, ClockCause, ClockInversion, ClockOverrun, Violation } from './model.ts'
export type { Recovery } from './slot-returns.ts'
export {
  freeSlotsFrom,
  type Outage,
  parseSlotSample,
  redisKeysOf,
  type SlotSample,
  type SlotSampling,
  slotSampleEveryMs,
  slotSampleScript,
} from './slot-samples.ts'
export type { Told, ToldHold } from './told.ts'
