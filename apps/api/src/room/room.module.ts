import { type DynamicModule, Module } from '@nestjs/common'
import { Redis } from 'ioredis'
import type { SessionKey } from '../config.ts'
import { DropsModule } from '../drops/drops.module.ts'
import { SignedTokens } from '../tokens/signed-tokens.ts'
import { Admissions } from './admissions.ts'
import { OrderKeys } from './order-keys.ts'
import { ProofOfWork } from './proof-of-work.ts'
import { RoomLine } from './room-line.ts'
import { RoomController } from './room.controller.ts'

@Module({})
export class RoomModule {
  static register(difficulty: number, orderKey: SessionKey): DynamicModule {
    return {
      module: RoomModule,
      imports: [DropsModule],
      controllers: [RoomController],
      providers: [
        { provide: ProofOfWork, useFactory: (tokens: SignedTokens) => new ProofOfWork(tokens, difficulty), inject: [SignedTokens] },
        { provide: OrderKeys, useValue: new OrderKeys(orderKey.secret) },
        Admissions,
        {
          provide: RoomLine,
          useFactory: (redis: Redis, tokens: SignedTokens, proofOfWork: ProofOfWork, orderKeys: OrderKeys, admissions: Admissions) =>
            new RoomLine(redis, tokens, proofOfWork, orderKeys, admissions),
          inject: [Redis, SignedTokens, ProofOfWork, OrderKeys, Admissions],
        },
      ],
    }
  }
}
