import { PostStatus } from '@prisma/client'
import { prisma } from '../../../config/database'
import { logger } from '../../../config/logger'
import { triggerRevalidation, postPaths } from '../../revalidation/revalidation.service'
import { checkArticleQuality } from '../../ai/quality'

/** Why an AI-written post must not go live (empty = fine). Human-written posts aren't gated. */
export function scheduledPostBlockers(post: { isAIGenerated: boolean; content: string }): string[] {
  if (!post.isAIGenerated) return []
  const report = checkArticleQuality(post.content)
  return [...report.hardFailures, ...report.softFailures]
}

/**
 * Publish any SCHEDULED posts whose scheduledFor time has passed. Runs every
 * 5 minutes. AI-written posts are re-checked by the quality gate first (posts
 * scheduled before the gate existed, or edited since): failures go back to
 * DRAFT instead of going live.
 */
export async function runPublishScheduled(): Promise<{ published: number; heldAsDraft: number }> {
  const now = new Date()
  const due = await prisma.post.findMany({
    where: { status: PostStatus.SCHEDULED, scheduledFor: { lte: now } },
    select: { id: true, slug: true, isAIGenerated: true, content: true, category: { select: { slug: true } } },
  })

  if (due.length === 0) return { published: 0, heldAsDraft: 0 }

  const ready = []
  const held = []
  for (const post of due) {
    const blockers = scheduledPostBlockers(post)
    if (blockers.length) {
      held.push(post.id)
      logger.warn('scheduled post held as draft by quality gate', { slug: post.slug, blockers })
    } else {
      ready.push(post)
    }
  }

  if (held.length) {
    await prisma.post.updateMany({
      where: { id: { in: held } },
      data: { status: PostStatus.DRAFT, scheduledFor: null },
    })
  }
  if (ready.length) {
    await prisma.post.updateMany({
      where: { id: { in: ready.map((p) => p.id) } },
      data: { status: PostStatus.PUBLISHED, publishedAt: now, scheduledFor: null },
    })

    // Revalidate the frontend for every newly-live post + listing pages.
    const paths = new Set<string>(['/', '/blog'])
    for (const p of ready) {
      postPaths(p.slug, p.category?.slug).forEach((path) => paths.add(path))
    }
    await triggerRevalidation([...paths])
  }

  logger.info('published scheduled posts', { count: ready.length, heldAsDraft: held.length })
  return { published: ready.length, heldAsDraft: held.length }
}
