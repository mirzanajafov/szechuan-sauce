import { parseArgs } from 'node:util'

export const sessionUsage =
  'usage: session/main.ts <series> [--rehearsal] [--trace, which samples Postgres and the APIs in every run and says so in the record]'

export interface SessionOptions {
  name: string
  rehearsal: boolean
  traced: boolean
}

function parsedArgs(args: readonly string[]) {
  try {
    return parseArgs({ args: [...args], options: { rehearsal: { type: 'boolean' }, trace: { type: 'boolean' } }, allowPositionals: true })
  } catch (error) {
    throw new Error(sessionUsage, { cause: error })
  }
}

export function sessionOptions(args: readonly string[]): SessionOptions {
  const { values, positionals } = parsedArgs(args)
  const [name, ...rest] = positionals
  if (name === undefined || rest.length > 0) throw new Error(sessionUsage)
  return { name, rehearsal: values.rehearsal === true, traced: values.trace === true }
}
