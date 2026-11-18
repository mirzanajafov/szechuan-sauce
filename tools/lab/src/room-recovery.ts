import { statusAnswer } from '@szechuan/contracts'
import type { RequestRecord } from '@szechuan/loadgen'
import type { FaultLog } from './faults.ts'

export const recoveryWindowMs = 30_000
const cursorSavedForMs = 1000

export interface RoomRecovery {
  landedAt: number
  admittedAgain: boolean
  untilAdmissionMs: number
  admissionsIn30s: number
}

export function admissionTimes(records: readonly RequestRecord[]): number[] {
  return records
    .filter((record) => record.type === 'status' && statusAnswer(record.answer)?.outcome === 'admitted')
    .map(({ endedAt }) => endedAt)
    .toSorted((a, b) => a - b)
}

export function landedAt({ downtimes, outage }: FaultLog): number | null {
  if (outage) return outage.stoppedAt
  const killed = downtimes.flatMap(({ killedAt }) => (killedAt === null ? [] : [killedAt]))
  return killed.length > 0 ? Math.min(...killed) : null
}

export function roomRecovery(admissions: readonly number[], landed: number, closedAt: number): RoomRecovery {
  const after = admissions.filter((at) => at > landed)
  const [first] = after
  return {
    landedAt: landed,
    admittedAgain: first !== undefined,
    untilAdmissionMs: (first ?? closedAt) - landed,
    admissionsIn30s: after.filter((at) => at <= landed + recoveryWindowMs).length,
  }
}

export function landingInTheRoom(admissions: readonly number[], landed: number, wiped: boolean): string[] {
  if (wiped) {
    return admissions.some((at) => at <= landed - cursorSavedForMs)
      ? []
      : ['the wipe landed before the room had admitted anyone a second earlier, so it had no saved cursor to rebuild from']
  }
  return admissions.some((at) => at < landed) ? [] : ['the fault landed before the room had admitted anyone, so it hit no running room']
}
