import { BadRequestException, type PipeTransform } from '@nestjs/common'

export class PositiveIdPipe implements PipeTransform<string, number> {
  constructor(private readonly what: string) {}

  transform(value: string): number {
    if (!/^[1-9]\d{0,14}$/.test(value)) throw new BadRequestException(`${this.what} is a positive integer of at most 15 digits`)
    return Number(value)
  }
}
