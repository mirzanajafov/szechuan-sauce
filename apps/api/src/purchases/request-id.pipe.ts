import { BadRequestException, Injectable, type PipeTransform } from '@nestjs/common'

@Injectable()
export class RequestIdPipe implements PipeTransform<string, number> {
  transform(value: string): number {
    if (!/^[1-9]\d{0,14}$/.test(value)) throw new BadRequestException('a purchase request id is a positive integer of at most 15 digits')
    return Number(value)
  }
}
