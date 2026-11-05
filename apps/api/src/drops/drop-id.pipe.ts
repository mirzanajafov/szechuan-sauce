import { Injectable, type PipeTransform } from '@nestjs/common'
import { positiveId } from '../positive-id.ts'

@Injectable()
export class DropIdPipe implements PipeTransform<string, number> {
  transform(value: string): number {
    return positiveId(value, 'a drop id')
  }
}
