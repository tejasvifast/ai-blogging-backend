import { PostStatus, Prisma, type ReviewStatus, type Role } from '@prisma/client'
import { prisma } from '../../config/database'
import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { ConflictError, ForbiddenError, NotFoundError } from '../../utils/errors'
import {
  formatFactSheet,
  researchRecord,
  reviewArticle,
  scoreEditorial,
  sheetFromRecord,
} from '../ai/review'
import { crossCheckArticle, withCrossCheck } from '../ai/crosscheck'
import { saveClaimRecords, storedPageTexts } from '../ai/evidence.service'
import { postPaths, triggerRevalidation } from '../revalidation/revalidation.service'

/**
 * Editorial review and approval of articles (TECHSAHI_QUALITY_STANDARDS.md §2–3).
 * - Re-run review: after an editor fixes an article, check it again (claims vs sources,
 *   fact check, checklist) and record the result.
 * - Approve: an editor puts a PASS article live (or on its proposed slot). An ADMIN can
 *   override a non-PASS review with a written note; the override is recorded.
 * The review status is written with raw SQL so a review never bumps `updatedAt`, which
 * the site shows as "Updated" and uses for dateModified — only real edits should change it.
 */

export interface Actor {
  id: string
  role: Role
}

/** Set Post.reviewStatus without touching updatedAt (not a content change). */
export async function setReviewStatus(postId: string, status: ReviewStatus): Promise<void> {
  await prisma.$executeRaw`UPDATE "Post" SET "reviewStatus" = ${status}::"ReviewStatus" WHERE id = ${postId}`
}

const latestResearch = (postId: string) =>
  prisma.articleReview.findFirst({
    where: { postId, research: { not: Prisma.AnyNull } },
    orderBy: { createdAt: 'desc' },
    select: { research: true },
  })

/** Re-run the full editorial review on the post's current content. */
export async function rerunReview(postId: string, actor: Actor, decidedBy: 'gate' | 'recheck' = 'gate') {
  const post = await prisma.post.findUnique({
    where: { id: postId },
    select: { id: true, title: true, content: true, isAIGenerated: true },
  })
  if (!post) throw new NotFoundError('Post not found')

  const sheet = sheetFromRecord((await latestResearch(postId))?.research)
  const scores = await scoreEditorial(
    post.title,
    post.content,
    sheet ? formatFactSheet(sheet) : null,
  )
  // Pages research already read are checked from their stored text (no re-download; works for
  // sites that block bots). Other posts are compared so a repeat is caught.
  const cited = [...post.content.matchAll(/\]\((https?:\/\/[^\s)]+)\)/g)].map((m) => m[1]!)
  const [pageTexts, existingPosts] = await Promise.all([
    storedPageTexts(cited),
    prisma.post.findMany({
      where: { id: { not: postId }, status: { not: 'ARCHIVED' } },
      select: { slug: true, content: true },
      orderBy: { createdAt: 'desc' },
      take: 300,
    }),
  ])
  const reviewed = await reviewArticle({
    topic: post.title,
    content: post.content,
    sheet,
    pageTexts,
    scores,
    existingPosts,
    allowWithoutResearch: true,
  })
  // Same post-write web cross-check as generation, for posts with stored research.
  const cross =
    sheet && env.DEFAULT_AI_PROVIDER === 'local' && env.WEB_RESEARCH
      ? await crossCheckArticle({ topic: post.title, content: post.content, sources: sheet.sources })
      : null
  const result = withCrossCheck(reviewed, cross)
  const review = await prisma.articleReview.create({
    data: {
      postId,
      status: result.status,
      decidedBy,
      reasons: result.reasons,
      claims: {
        summary: { ...result.summary },
        claims: result.claims.map((c) => ({
          text: c.text,
          urls: c.urls,
          verdict: c.verdict,
          missing: c.missing,
        })),
        unattributedBenchmarks: result.unattributedBenchmarks,
        factCheck: result.factCheck,
        checklist: scores ? { ...scores } : null,
      } as unknown as Prisma.InputJsonValue,
      research: researchRecord(sheet) as unknown as Prisma.InputJsonValue,
      note: `Re-run by ${actor.id}${sheet ? '' : ' (no stored research: claims checked against cited pages only)'}`,
    },
  })
  await setReviewStatus(postId, result.status)
  await saveClaimRecords(postId, 'article', result.records)
  if (cross) await saveClaimRecords(postId, 'crosscheck', cross.rows)
  logger.info('article re-reviewed', { postId, status: result.status, reasons: result.reasons })
  return review
}

/** Review history (newest first) for the admin post page. */
export function listReviews(postId: string) {
  return prisma.articleReview.findMany({
    where: { postId },
    orderBy: { createdAt: 'desc' },
    take: 20,
  })
}

/**
 * AI articles may only go live with a PASS review, unless an ADMIN overrides with a note.
 * Hand-written posts aren't gated. Returns the override note to record, if any.
 */
export function assertPublishable(
  post: { isAIGenerated: boolean; reviewStatus: ReviewStatus | null },
  actor: Actor,
  override?: { note?: string },
): void {
  if (!post.isAIGenerated || post.reviewStatus === 'PASS') return
  if (!override) {
    throw new ConflictError(
      `This AI article's review is ${post.reviewStatus ?? 'missing'}. Fix it and re-run the review, or have an admin approve with an override note.`,
    )
  }
  if (actor.role !== 'ADMIN')
    throw new ForbiddenError('Only an admin can override an editorial review')
  if (!override.note || override.note.trim().length < 10) {
    throw new ConflictError(
      'An override needs a note (at least 10 characters) explaining why it is safe to publish',
    )
  }
}

/**
 * Approve & publish. A proposed future slot (campaign) → SCHEDULED for it; otherwise
 * PUBLISHED now. Records the editor's decision in the review history.
 */
export async function approvePost(postId: string, actor: Actor, override?: { note?: string }) {
  const post = await prisma.post.findUnique({
    where: { id: postId },
    select: {
      id: true,
      slug: true,
      status: true,
      isAIGenerated: true,
      reviewStatus: true,
      scheduledFor: true,
      category: { select: { slug: true } },
    },
  })
  if (!post) throw new NotFoundError('Post not found')
  if (post.status === PostStatus.PUBLISHED) throw new ConflictError('Post is already published')
  assertPublishable(post, actor, override)

  const now = new Date()
  const scheduled = post.scheduledFor !== null && post.scheduledFor.getTime() > now.getTime()
  const overriding = post.isAIGenerated && post.reviewStatus !== 'PASS'
  const [updated] = await prisma.$transaction([
    prisma.post.update({
      where: { id: postId },
      data: scheduled
        ? { status: PostStatus.SCHEDULED }
        : { status: PostStatus.PUBLISHED, publishedAt: now, scheduledFor: null },
      select: { id: true, slug: true, status: true, publishedAt: true, scheduledFor: true },
    }),
    prisma.articleReview.create({
      data: {
        postId,
        status: post.reviewStatus ?? 'PASS',
        decidedBy: `editor:${actor.id}`,
        reasons: [
          overriding
            ? `approved with override (review was ${post.reviewStatus ?? 'missing'})`
            : 'approved for publication',
        ],
        ...(override?.note ? { note: override.note.trim() } : {}),
      },
    }),
    // Campaign items track the post they produced.
    prisma.campaignItem.updateMany({
      where: { postId, status: { in: ['AWAITING_APPROVAL', 'SCHEDULED'] } },
      data: { status: scheduled ? 'SCHEDULED' : 'PUBLISHED' },
    }),
  ])
  logger.info('article approved', {
    postId,
    by: actor.id,
    status: updated.status,
    override: overriding,
  })
  if (!scheduled) void triggerRevalidation(postPaths(post.slug, post.category.slug))
  return updated
}
