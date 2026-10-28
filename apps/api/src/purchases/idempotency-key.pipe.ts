import { BadRequestException, Injectable, type PipeTransform } from '@nestjs/common'

@Injectable()
export class IdempotencyKeyPipe implements PipeTransform<unknown, string> {
  transform(key: unknown): string {
    if (typeof key !== 'string' || !/^[\x21-\x7e]{8,64}$/.test(key))
      throw new BadRequestException('Idempotency-Key must be 8 to 64 printable characters without spaces')
    return key
  }
}
