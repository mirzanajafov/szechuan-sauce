export interface CrowdConfig {
  apiUrls: string[]
  databaseUrl: string
  redisUrl: string
  sessionKey: string
  buyers: number
  windowMs: number
  earlyShare: number
}

export const mostBuyers = 10_000
export const longestWindowMs = 120_000

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, least: number, most: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < least || value > most) {
    throw new Error(`${name} must be a whole number from ${String(least)} to ${String(most)}, not ${raw}`)
  }
  return value
}

function share(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0 || value >= 1) throw new Error(`${name} must be a share from 0 up to but not including 1, not ${raw}`)
  return value
}

function urls(raw: string): string[] {
  const list = raw.split(',')
  for (const url of list) {
    if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw new Error(`API_URLS must be a comma-separated list of http URLs, not ${raw}`)
  }
  return list
}

function signingKey(raw: string): string {
  const [first = ''] = raw.split(',')
  const [id, secret, ...rest] = first.split(':')
  if (!id || !secret || rest.length > 0 || Buffer.from(secret, 'base64').length < 32) {
    throw new Error('SESSION_KEYS must start with an id:secret entry whose secret is base64 of at least 32 bytes')
  }
  return first
}

export function readCrowdConfig(env: NodeJS.ProcessEnv): CrowdConfig {
  return {
    apiUrls: urls(required(env, 'API_URLS')),
    databaseUrl: required(env, 'DATABASE_URL'),
    redisUrl: required(env, 'REDIS_URL'),
    sessionKey: signingKey(required(env, 'SESSION_KEYS')),
    buyers: integer(env, 'CROWD_BUYERS', mostBuyers, 1, mostBuyers),
    windowMs: integer(env, 'CROWD_WINDOW_MS', 30_000, 1, longestWindowMs),
    earlyShare: share(env, 'CROWD_EARLY_SHARE', 0.5),
  }
}
