import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { redis } from '../../config/redis'
import { isSearchConsoleConfigured, submitSitemap } from '../analytics/searchConsole'
import { isPublicSite } from './site'

/**
 * Google side of "tell search engines about new posts". Google's Indexing API
 * is only allowed for job-posting and livestream pages, so instead we
 * re-submit the sitemap through the Search Console API; Googlebot then
 * refetches it and finds new/updated posts by their <lastmod>.
 */

const THROTTLE_KEY = 'seo:gsc-sitemap'
const THROTTLE_SECONDS = 30 * 60

export function sitemapUrl(): string {
  return new URL('/sitemap.xml', env.FRONTEND_URL).toString()
}

/** Re-submit the sitemap when post pages changed (at most once per 30 min). Never throws. */
export async function notifyGoogle(paths: string[]): Promise<void> {
  if (!isSearchConsoleConfigured() || !isPublicSite()) return
  if (!paths.some((p) => /^\/blog\/[^/]+$/.test(p))) return

  try {
    const first = await redis.set(THROTTLE_KEY, '1', 'EX', THROTTLE_SECONDS, 'NX')
    if (first !== 'OK') {
      logger.debug('Google sitemap re-submit throttled')
      return
    }
    await submitSitemap(sitemapUrl())
    logger.info('sitemap re-submitted to Google', { sitemap: sitemapUrl() })
  } catch (err) {
    logger.warn('Google sitemap re-submit failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
