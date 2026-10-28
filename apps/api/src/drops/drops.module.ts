import { Module } from '@nestjs/common'
import { DropsRepository } from './drops.repository.ts'

@Module({
  providers: [DropsRepository],
  exports: [DropsRepository],
})
export class DropsModule {}
