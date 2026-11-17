import { Module } from '@nestjs/common'
import { Outstanding } from './outstanding.ts'

@Module({
  providers: [Outstanding],
  exports: [Outstanding],
})
export class OutstandingModule {}
