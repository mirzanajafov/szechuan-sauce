import { Module } from '@nestjs/common'
import { Admissions } from './admissions.ts'

@Module({
  providers: [Admissions],
  exports: [Admissions],
})
export class AdmissionsModule {}
