import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { pingIndexNow, toSiteUrls } from '../seo/indexNow'
import { notifyGoogle } from '../seo/googleSitemap'

/**
 * Build the set of frontend paths affected by a post change.
 */
export function postPaths(slug: string, categorySlug?: string | null): string[] {
  const paths = ['/', '/blog', `/blog/${slug}`]
  if (categorySlug) paths.push(`/category/${categorySlug}`)
  return paths
}

/**
 * Tell the Next.js frontend to revalidate (ISR) the given paths, and notify
 * search engines (IndexNow + Google sitemap re-submit). Best-effort:
 * a revalidation failure must never break the mutation that triggered it, so
 * errors are logged and swallowed.
 */
export async function triggerRevalidation(paths: string[]): Promise<void> {
  if (paths.length === 0) return
  // The same public pages changed, so let search engines know too:
  // IndexNow (Bing & co.) and a throttled sitemap re-submit for Google.
  void pingIndexNow(toSiteUrls(paths))
  void notifyGoogle(paths)

  const url = `${env.FRONTEND_URL}/api/revalidate`
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-revalidate-secret': env.REVALIDATE_SECRET,
      },
      body: JSON.stringify({ paths }),
      // Don't hang the caller if the frontend is slow/unreachable.
      signal: AbortSignal.timeout(5000),
    })

    if (!res.ok) {
      logger.warn('revalidation returned non-OK', { status: res.status, paths })
      return
    }
    logger.debug('revalidation triggered', { paths })
  } catch (err) {
    logger.warn('revalidation request failed', {
      url,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
