import { type DynamicModule, Module } from '@nestjs/common'
import type { LineOrder } from '../config.ts'
import { DropsModule } from '../drops/drops.module.ts'
import { SignedTokens } from '../tokens/signed-tokens.ts'
import { AdmissionsModule } from './admissions.module.ts'
import { OrderKeys } from './order-keys.ts'
import { ProofOfWork } from './proof-of-work.ts'
import { RoomLine } from './room-line.ts'
import { RoomController } from './room.controller.ts'

@Module({})
export class RoomModule {
  static register(difficulty: number, orderSecret: Buffer, lineOrder: LineOrder): DynamicModule {
    return {
      module: RoomModule,
      imports: [DropsModule, AdmissionsModule],
      controllers: [RoomController],
      providers: [
        { provide: ProofOfWork, useFactory: (tokens: SignedTokens) => new ProofOfWork(tokens, difficulty), inject: [SignedTokens] },
        { provide: OrderKeys, useValue: new OrderKeys(orderSecret, lineOrder) },
        RoomLine,
      ],
    }
  }
}
