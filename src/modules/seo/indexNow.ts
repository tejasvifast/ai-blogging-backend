import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { isPublicSite } from './site'

/**
 * IndexNow: tells Bing (which also feeds DuckDuckGo, Yahoo and ChatGPT search),
 * Yandex, Seznam and Naver that URLs changed, so they recrawl within minutes
 * instead of days. The key is public by design; the frontend serves it at
 * /indexnow-key.txt so the engines can verify we own the host.
 */

const ENDPOINT = 'https://api.indexnow.org/indexnow'
const MAX_URLS = 10_000

export function isIndexNowEnabled(): boolean {
  return Boolean(env.INDEXNOW_KEY) && isPublicSite()
}

/** Absolute public URLs for site paths ("/blog/x" → "https://site/blog/x"). */
export function toSiteUrls(paths: string[]): string[] {
  return [...new Set(paths.map((p) => new URL(p, env.FRONTEND_URL).toString()))]
}

/** Submit changed URLs. Best-effort: logs and never throws. */
export async function pingIndexNow(urls: string[], fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!isIndexNowEnabled() || urls.length === 0) return
  const site = new URL(env.FRONTEND_URL)
  try {
    const res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        host: site.hostname,
        key: env.INDEXNOW_KEY,
        keyLocation: `${site.origin}/indexnow-key.txt`,
        urlList: urls.slice(0, MAX_URLS),
      }),
      signal: AbortSignal.timeout(10_000),
    })
    // 200 = accepted, 202 = accepted (key validation pending).
    if (res.status === 200 || res.status === 202) {
      logger.info('IndexNow submitted', { count: urls.length, status: res.status })
    } else {
      logger.warn('IndexNow rejected submission', { status: res.status, count: urls.length })
    }
  } catch (err) {
    logger.warn('IndexNow request failed', { error: err instanceof Error ? err.message : String(err) })
  }
}
