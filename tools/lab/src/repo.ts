import { fileURLToPath } from 'node:url'

export const repo = fileURLToPath(new URL('../../..', import.meta.url))
