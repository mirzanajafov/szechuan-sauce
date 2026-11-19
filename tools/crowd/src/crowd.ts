import type { IssuedChallenge } from '@szechuan/contracts'
import { type Human, humanAddress, phoneSolveTimes, seededRandom, withEarlyArrivals } from '@szechuan/loadgen'
import { type CrowdBuyer, crowdBuyer } from './buyers.ts'
import type { CrowdConfig } from './config.ts'
import type { DemoDrop } from './drops.ts'

export interface Signers {
  session: (buyer: CrowdBuyer) => string
  challenge: (drop: DemoDrop, buyer: CrowdBuyer) => IssuedChallenge
}

type Size = Pick<CrowdConfig, 'buyers' | 'windowMs' | 'earlyShare'>

export function arrivalsOf(drop: DemoDrop, { buyers, windowMs, earlyShare }: Size): number[] {
  const steady = Array.from({ length: buyers }, (_, index) => (index * windowMs) / buyers)
  return drop.room ? withEarlyArrivals(steady, earlyShare, drop.startsAt - drop.opensAt) : steady
}

export function humansOf(drop: DemoDrop, size: Size, signers: Signers): Human[] {
  return arrivalsOf(drop, size).flatMap((offset, index) => {
    const arrivesAt = drop.startsAt + offset
    if (arrivesAt >= drop.endsAt) return []
    const buyer = crowdBuyer(index)
    return [
      {
        buyer: index,
        client: { actor: 'human', address: humanAddress(index, size.buyers) },
        token: signers.session(buyer),
        dropId: drop.id,
        arrivesAt,
        endsAt: drop.endsAt,
        random: seededRandom(Math.imul(drop.id, 0x9e3779b1) + index),
        ...(drop.room && { room: phoneSolveTimes, mintChallenge: () => signers.challenge(drop, buyer) }),
      },
    ]
  })
}
