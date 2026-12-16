import { PostStatus } from '@prisma/client'
import { prisma } from '../../../config/database'
import { logger } from '../../../config/logger'

/**
 * Daily (3 AM) report of DRAFT posts that haven't been touched in `olderThanDays` days.
 *
 * It used to delete them. It no longer deletes anything: AI articles wait as drafts for an
 * editor's approval (REQUIRE_EDITOR_APPROVAL), and articles are never deleted without the
 * owner's approval (TECHSAHI_QUALITY_STANDARDS.md). Stale drafts are listed in the log so
 * an editor can approve, fix or archive them from the admin panel.
 */
export async function runCleanupDrafts(
  olderThanDays = 30,
): Promise<{ deleted: number; stale: number }> {
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000)

  const stale = await prisma.post.findMany({
    where: { status: PostStatus.DRAFT, updatedAt: { lt: cutoff } },
    select: { slug: true },
  })

  if (stale.length > 0) {
    logger.info('stale drafts awaiting a decision (not deleted)', {
      count: stale.length,
      olderThanDays,
      slugs: stale.map((p) => p.slug).slice(0, 20),
    })
  }
  return { deleted: 0, stale: stale.length }
}
