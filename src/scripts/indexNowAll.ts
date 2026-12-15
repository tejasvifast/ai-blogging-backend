import { prisma } from '../config/database'
import { logger } from '../config/logger'
import { disconnectRedis } from '../config/redis'
import { isSearchConsoleConfigured, submitSitemap } from '../modules/analytics/searchConsole'
import { sitemapUrl } from '../modules/seo/googleSitemap'
import { isIndexNowEnabled, pingIndexNow, toSiteUrls } from '../modules/seo/indexNow'
import { isPublicSite } from '../modules/seo/site'

/**
 * One-off: notify search engines about every public page — IndexNow (Bing &
 * co.) gets all URLs, Google gets the sitemap re-submitted (no throttle).
 * `npm run seo:notify-all` locally, or `node dist/scripts/indexNowAll.js` on the server.
 */
async function main(): Promise<void> {
  if (isSearchConsoleConfigured() && isPublicSite()) {
    await submitSitemap(sitemapUrl())
      .then(() => logger.info('sitemap re-submitted to Google', { sitemap: sitemapUrl() }))
      .catch((err) => logger.warn('Google sitemap re-submit failed', { error: String(err) }))
  } else {
    logger.warn('Google sitemap re-submit skipped: set GSC_SITE_URL and a public FRONTEND_URL')
  }
  if (!isIndexNowEnabled()) {
    logger.warn('IndexNow is off: set INDEXNOW_KEY and a public FRONTEND_URL')
    return
  }
  const [posts, categories] = await Promise.all([
    prisma.post.findMany({
      where: { status: 'PUBLISHED', publishedAt: { lte: new Date() } },
      select: { slug: true },
    }),
    prisma.category.findMany({ select: { slug: true } }),
  ])
  const urls = toSiteUrls([
    '/',
    '/blog',
    ...categories.map((c) => `/category/${c.slug}`),
    ...posts.map((p) => `/blog/${p.slug}`),
  ])
  await pingIndexNow(urls)
}

main()
  .catch((err) => logger.error('seo:notify-all failed', { error: String(err) }))
  // Close both connections so the process exits (an open Redis socket keeps it alive).
  .finally(() => Promise.all([prisma.$disconnect(), disconnectRedis()]))
