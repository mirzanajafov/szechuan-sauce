import { loadWebConfig } from './server/config.ts'

export function register(): void {
  loadWebConfig(process.env)
}
