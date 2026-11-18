export interface WebConfig {
  apiUrl: URL
}

export function loadWebConfig(env: NodeJS.ProcessEnv): WebConfig {
  const apiUrl = env.API_URL
  if (apiUrl === undefined || apiUrl === '') throw new Error('API_URL is required')
  if (!URL.canParse(apiUrl)) throw new Error(`API_URL must be a URL such as http://api:3150, got "${apiUrl}"`)
  return { apiUrl: new URL(apiUrl) }
}
