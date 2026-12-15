import { env } from '../../config/env'

/** True when FRONTEND_URL is the real public site (not localhost dev). */
export function isPublicSite(): boolean {
  try {
    const host = new URL(env.FRONTEND_URL).hostname
    return host !== 'localhost' && host !== '127.0.0.1'
  } catch {
    return false
  }
}
