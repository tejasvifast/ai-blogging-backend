import { prisma } from '../config/database'
import { logger } from '../config/logger'
import { disconnectRedis } from '../config/redis'
import { findCoverImage } from '../modules/ai/image.service'
import { postPaths, triggerRevalidation } from '../modules/revalidation/revalidation.service'

/**
 * One-off: give published posts without a cover an Unsplash cover (same lookup
 * as new AI posts). Only fills empty fields; never overwrites or deletes.
 * Dry run by default — `npm run covers:backfill -- --apply` to write.
 * `--query=<slug>:<search terms>` overrides the search for one post.
 * `--replace=<slug>,<slug>` also gives these posts a new cover (e.g. duplicates).
 */
async function main(): Promise<void> {
  const apply = process.argv.includes('--apply')
  const queries = new Map(
    process.argv
      .filter((a) => a.startsWith('--query='))
      .map((a) => a.slice('--query='.length).split(/:(.*)/s).slice(0, 2) as [string, string]),
  )
  const replace = (process.argv.find((a) => a.startsWith('--replace='))?.slice('--replace='.length) ?? '')
    .split(',')
    .filter(Boolean)
  const posts = await prisma.post.findMany({
    where: { status: 'PUBLISHED', OR: [{ coverImage: null }, { slug: { in: replace } }] },
    select: {
      id: true,
      slug: true,
      title: true,
      keywords: true,
      category: { select: { slug: true, name: true } },
    },
  })
  // Covers already on the site, so each post gets a different photo.
  const used = (
    await prisma.post.findMany({ where: { coverImage: { not: null } }, select: { coverImage: true } })
  ).map((p) => p.coverImage!)
  logger.info(`${posts.length} published posts to give a cover${apply ? '' : ' (dry run)'}`)

  for (const post of posts) {
    // Specific keywords first, then broader searches if Unsplash has nothing.
    const custom = queries.get(post.slug)
    const attempts = (
      custom ? [[custom]] : [post.keywords, post.keywords.slice(0, 1), [post.category.name]]
    ).filter((k) => k.length)
    let cover = null
    for (const keywords of attempts) {
      cover = await findCoverImage(keywords, post.title, used)
      if (cover) break
    }
    if (!cover) {
      logger.warn('no cover found', { slug: post.slug })
      continue
    }
    used.push(cover.url)
    logger.info(`${post.slug} → ${cover.url.split('?')[0]} (${cover.credit ?? 'no credit'})`)
    if (!apply) continue
    // Guard against a cover added meanwhile: only update if still empty.
    const { count } = await prisma.post.updateMany({
      where: replace.includes(post.slug) ? { id: post.id } : { id: post.id, coverImage: null },
      data: { coverImage: cover.url, coverImageAlt: cover.alt, coverImageCredit: cover.credit ?? null },
    })
    if (count) await triggerRevalidation(postPaths(post.slug, post.category.slug))
  }
}

main()
  .catch((err) => logger.error('covers:backfill failed', { error: String(err) }))
  // Close both connections so the process exits (an open Redis socket keeps it alive).
  .finally(() => Promise.all([prisma.$disconnect(), disconnectRedis()]))
