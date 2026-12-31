import { PostStatus } from '@prisma/client'
import { prisma } from '../../../config/database'
import { logger } from '../../../config/logger'
import { triggerRevalidation, postPaths } from '../../revalidation/revalidation.service'
import { checkArticleQuality } from '../../ai/quality'
import { cachedNextDue, rememberNextDue } from '../nextDue'

/** Why an AI-written post must not go live (empty = fine). Human-written posts aren't gated. */
export function scheduledPostBlockers(post: { isAIGenerated: boolean; content: string }): string[] {
  if (!post.isAIGenerated) return []
  const report = checkArticleQuality(post.content)
  return [...report.hardFailures, ...report.softFailures]
}

/** Cache when the earliest remaining SCHEDULED post is due, so later runs can skip the database. */
async function rememberEarliestScheduled(): Promise<void> {
  const next = await prisma.post.findFirst({
    where: { status: PostStatus.SCHEDULED, scheduledFor: { not: null } },
    orderBy: { scheduledFor: 'asc' },
    select: { scheduledFor: true },
  })
  await rememberNextDue(next?.scheduledFor ?? null)
}

/**
 * Publish any SCHEDULED posts whose scheduledFor time has passed. Runs every
 * 5 minutes, but reads the database only when a post is due (or the cached due
 * time expired) so Neon can suspend while nothing happens (see nextDue.ts).
 * AI-written posts are re-checked by the quality gate first (posts
 * scheduled before the gate existed, or edited since): failures go back to
 * DRAFT instead of going live.
 */
export async function runPublishScheduled(): Promise<{ published: number; heldAsDraft: number; skipped?: boolean }> {
  const now = new Date()
  const nextDue = await cachedNextDue()
  if (nextDue === 'none' || (nextDue && nextDue > now)) return { published: 0, heldAsDraft: 0, skipped: true }

  const due = await prisma.post.findMany({
    where: { status: PostStatus.SCHEDULED, scheduledFor: { lte: now } },
    select: { id: true, slug: true, isAIGenerated: true, content: true, category: { select: { slug: true } } },
  })

  if (due.length === 0) {
    await rememberEarliestScheduled()
    return { published: 0, heldAsDraft: 0 }
  }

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

  await rememberEarliestScheduled()
  logger.info('published scheduled posts', { count: ready.length, heldAsDraft: held.length })
  return { published: ready.length, heldAsDraft: held.length }
}
