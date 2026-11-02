import { Module } from '@nestjs/common'
import { DropSlots } from './drop-slots.ts'

@Module({
  providers: [DropSlots],
  exports: [DropSlots],
})
export class SlotsModule {}
