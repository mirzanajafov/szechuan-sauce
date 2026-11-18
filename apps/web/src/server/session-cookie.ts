const dayInSeconds = 24 * 60 * 60

export const sessionCookieName = 'session'

export interface SessionCookie {
  name: typeof sessionCookieName
  value: string
  httpOnly: true
  secure: true
  sameSite: 'strict'
  path: '/'
  maxAge: number
}

export function sessionCookie(token: string): SessionCookie {
  return { name: sessionCookieName, value: token, httpOnly: true, secure: true, sameSite: 'strict', path: '/', maxAge: dayInSeconds }
}
