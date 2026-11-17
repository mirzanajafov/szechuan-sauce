import { type DynamicModule, Module } from '@nestjs/common'
import { DropsModule } from '../drops/drops.module.ts'
import { SlotsModule } from '../slots/slots.module.ts'
import { ROOM_TICK_MS, RoomAdmissions } from './room-admissions.ts'

@Module({})
export class RoomAdmissionsModule {
  static register(tickMs: number): DynamicModule {
    return {
      module: RoomAdmissionsModule,
      imports: [DropsModule, SlotsModule],
      providers: [RoomAdmissions, { provide: ROOM_TICK_MS, useValue: tickMs }],
    }
  }
}
