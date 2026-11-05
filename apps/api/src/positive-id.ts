import { BadRequestException } from '@nestjs/common'

export function positiveId(value: string, what: string): number {
  if (!/^[1-9]\d{0,14}$/.test(value)) throw new BadRequestException(`${what} is a positive integer of at most 15 digits`)
  return Number(value)
}
