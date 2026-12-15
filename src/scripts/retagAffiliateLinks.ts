import { prisma } from '../config/database'
import { logger } from '../config/logger'
import { disconnectRedis } from '../config/redis'
import { affiliateTagsFromEnv, retagMarkdown } from '../modules/ai/links'
import { postPaths, triggerRevalidation } from '../modules/revalidation/revalidation.service'

/**
 * One-off, after adding affiliate IDs (AMAZON_TAG_* / FLIPKART_AFFILIATE_ID):
 * add them to store links in posts written before the IDs were set, so those
 * links earn too. Only edits store URLs (+ disclosure line); never deletes.
 * Dry run by default — `npm run affiliate:retag -- --apply` to write.
 */
async function main(): Promise<void> {
  const apply = process.argv.includes('--apply')
  const tags = affiliateTagsFromEnv()
  if (!Object.values(tags).some(Boolean)) {
    logger.warn('No affiliate IDs set: add AMAZON_TAG_US (and UK/IN, FLIPKART_AFFILIATE_ID) first')
    return
  }
  const posts = await prisma.post.findMany({
    where: {
      OR: ['www.amazon.', 'www.flipkart.com/search'].map((s) => ({ content: { contains: s } })),
    },
    select: { id: true, slug: true, content: true, status: true, category: { select: { slug: true } } },
  })

  let changed = 0
  for (const post of posts) {
    const content = retagMarkdown(post.content, tags)
    if (content === post.content) continue
    changed++
    logger.info(`${apply ? 'retagging' : 'would retag'} ${post.slug} (${post.status})`)
    if (!apply) continue
    await prisma.post.update({ where: { id: post.id }, data: { content } })
    if (post.status === 'PUBLISHED') await triggerRevalidation(postPaths(post.slug, post.category.slug))
  }
  logger.info(`${changed} of ${posts.length} posts with store links ${apply ? 'retagged' : 'need retagging (dry run)'}`)
}

main()
  .catch((err) => logger.error('affiliate:retag failed', { error: String(err) }))
  // Close both connections so the process exits (an open Redis socket keeps it alive).
  .finally(() => Promise.all([prisma.$disconnect(), disconnectRedis()]))
