import { PostStatus, type Prisma } from '@prisma/client'
import { prisma } from '../../../config/database'
import { logger } from '../../../config/logger'
import {
  checkBenchmarks,
  extractClaims,
  pageCache,
  summariseClaims,
  verifyClaims,
} from '../../ai/factcheck'
import { setReviewStatus } from '../../posts/review.service'

/**
 * Post-publication accuracy check (TECHSAHI_QUALITY_STANDARDS.md §7). Run on demand from
 * Admin → Scheduler (no API cost: it only downloads cited pages). Re-checks the
 * live articles that were checked longest ago — most-read first — against their cited
 * sources: dead references, figures no longer on the cited page, unsourced figures and
 * unattributed benchmarks.
 *
 * It never unpublishes or edits anything. An article with problems is set to
 * NEEDS_REVISION (shown in the admin "Needs review" list) for a human to correct; every
 * run is recorded in ArticleReview (decidedBy "recheck"), which is the corrections trail.
 * The review status is written without touching updatedAt, so the public "Updated" date
 * only changes when the article itself is corrected.
 */
export const RECHECK_BATCH = 5

export async function runRecheckPublished(
  batch = RECHECK_BATCH,
): Promise<{ checked: number; flagged: string[] }> {
  const posts = await prisma.post.findMany({
    where: { status: PostStatus.PUBLISHED },
    select: {
      id: true,
      slug: true,
      content: true,
      views: true,
      reviewStatus: true,
      reviews: {
        where: { decidedBy: 'recheck' },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { createdAt: true },
      },
    },
  })
  const lastChecked = (p: (typeof posts)[number]) => p.reviews[0]?.createdAt.getTime() ?? 0
  // Never-checked first, then oldest check; ties go to the most-read article.
  const due = posts
    .sort((a, b) => lastChecked(a) - lastChecked(b) || b.views - a.views)
    .slice(0, batch)

  const fetchPage = pageCache()
  const flagged: string[] = []
  for (const post of due) {
    const claims = await verifyClaims(extractClaims(post.content), fetchPage)
    const benchmarks = checkBenchmarks(post.content)
    const summary = summariseClaims(claims, benchmarks)
    const problems = [
      summary.deadLinks && `${summary.deadLinks} claim(s) cite a dead page`,
      summary.notFound &&
        `${summary.notFound} claim(s) with figures no longer found on the cited page`,
      summary.unsourced && `${summary.unsourced} figure(s) without a source link`,
      summary.unattributedBenchmarks &&
        `${summary.unattributedBenchmarks} benchmark(s) without who measured them`,
    ].filter((p): p is string => Boolean(p))

    const status = problems.length ? 'NEEDS_REVISION' : (post.reviewStatus ?? 'PASS')
    await prisma.articleReview.create({
      data: {
        postId: post.id,
        status,
        decidedBy: 'recheck',
        reasons: problems.length ? problems : ['re-check found no new problems'],
        claims: {
          summary: { ...summary },
          flagged: claims
            .filter((c) => c.verdict !== 'verified' && c.verdict !== 'unverifiable')
            .map((c) => ({ text: c.text, verdict: c.verdict, missing: c.missing, urls: c.urls })),
          unattributedBenchmarks: benchmarks,
        } as unknown as Prisma.InputJsonValue,
      },
    })
    if (problems.length) {
      flagged.push(post.slug)
      if (post.reviewStatus !== 'NEEDS_REVISION' && post.reviewStatus !== 'FAIL')
        await setReviewStatus(post.id, 'NEEDS_REVISION')
    }
  }
  logger.info('published articles re-checked', { checked: due.length, flagged })
  return { checked: due.length, flagged }
}
