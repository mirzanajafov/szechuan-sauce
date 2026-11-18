import { Injectable } from '@nestjs/common'
import type { BotMutant, RateLimited } from '@szechuan/contracts'
import { RateLimits } from '../../src/limits/rate-limits.ts'
import { Admissions } from '../../src/room/admissions.ts'
import { RoomLine } from '../../src/room/room-line.ts'
import type { Swap } from '../support/overridden.ts'

@Injectable()
export class CapsPerAccount extends RoomLine {
  protected override capSubject({ accountId }: { address: string; accountId: string }): string {
    return accountId
  }
}

@Injectable()
export class AdmitsAnySession extends Admissions {
  protected override heldBy(): boolean {
    return true
  }
}

@Injectable()
export class CountsNoAccounts extends RateLimits {
  override newAccount(): Promise<RateLimited | undefined> {
    return Promise.resolve(undefined)
  }
}

export const botMutants = {
  M13: [RoomLine, CapsPerAccount],
  M14: [Admissions, AdmitsAnySession],
  M15: [RateLimits, CountsNoAccounts],
} as const satisfies Record<Exclude<BotMutant, 'M12'>, Swap>

const trustsEveryHop: Extract<BotMutant, 'M12'> = 'M12'
const names = [trustsEveryHop, ...Object.keys(botMutants)]

const isSwapped = (name: string): name is keyof typeof botMutants => Object.hasOwn(botMutants, name)

export interface BotMutantsServed {
  swaps: Swap[]
  trustsEveryHop: boolean
}

export function botMutantsFrom(value: string | undefined): BotMutantsServed {
  const named = (value ?? '').split(',').filter((name) => name !== '')
  if (named.length === 0) throw new Error(`MUTANTS must name the mutants this image serves, from ${names.join(', ')}`)
  const unknown = named.filter((name) => name !== trustsEveryHop && !isSwapped(name))
  if (unknown.length > 0) throw new Error(`MUTANTS names ${unknown.join(', ')}, and the mutants are ${names.join(', ')}`)
  return { swaps: named.filter(isSwapped).map((name) => botMutants[name]), trustsEveryHop: named.includes(trustsEveryHop) }
}
