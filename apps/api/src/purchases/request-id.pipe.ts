import { Injectable, type PipeTransform } from '@nestjs/common'
import { positiveId } from '../positive-id.ts'

@Injectable()
export class RequestIdPipe implements PipeTransform<string, number> {
  transform(value: string): number {
    return positiveId(value, 'a purchase request id')
  }
}
