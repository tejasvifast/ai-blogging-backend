import type { Prisma } from '@prisma/client'
import { prisma } from '../../../config/database'
import { env } from '../../../config/env'
import { logger } from '../../../config/logger'
import { sendEmail } from '../../../utils/email'
import { generateArticle } from '../../ai/ai.service'
import { fetchFeeds, rankTopics, type TopicCandidate } from '../../ai/research.local'

/**
 * Daily ₹0 article (local model): find today's best-covered tech story in free official
 * feeds, research it from those pages, write it, review it, and save it as a DRAFT for the
 * editor. One article per day at most; a second run the same day does nothing. Never
 * retried (a failed attempt is logged and emailed, not repeated).
 */
const NOTIFY_TO = 'tejasvi.fast@gmail.com'

const istDay = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10)

async function notify(subject: string, lines: string[]): Promise<void> {
  await sendEmail({
    to: NOTIFY_TO,
    subject: `TechSahi: ${subject}`,
    html: lines.map((l) => `<p>${l.replace(/</g, '&lt;')}</p>`).join(''),
    text: lines.join('\n'),
  })
}

export async function runDailyLocalArticle(): Promise<{ status: string; postId?: string }> {
  const day = istDay()
  const already = await prisma.researchTopic.findFirst({
    where: { day, status: { in: ['SELECTED', 'WRITTEN', 'FAILED'] } },
  })
  if (already) {
    logger.info('daily article already attempted today — skipping', { day })
    return { status: 'skipped' }
  }

  const [items, existing, author, categories] = await Promise.all([
    fetchFeeds(),
    prisma.post.findMany({ where: { status: { not: 'ARCHIVED' } }, select: { title: true } }),
    prisma.user.findFirst({
      where: { email: { in: env.ADMIN_EMAILS }, posts: { some: {} } },
      select: { id: true },
    }),
    prisma.category.findMany({ select: { id: true, slug: true } }),
  ])
  if (!author) throw new Error('No admin author found for daily articles')

  // Need at least two independent sites, so the article never rests on a single page.
  const ranked = rankTopics(items, existing.map((p) => p.title)).filter((c) => c.domains >= 2)
  const toRow = (c: TopicCandidate, status: string) => ({
    day,
    title: c.title.slice(0, 300),
    category: c.category,
    sources: c.items.map((i) => ({
      title: i.title,
      url: i.url,
      site: i.feed.name,
      official: i.feed.official,
      publishedAt: i.publishedAt?.toISOString() ?? null,
    })) as unknown as Prisma.InputJsonValue,
    domains: c.domains,
    score: c.score,
    status,
  })
  const top = ranked[0]
  if (ranked.length) {
    await prisma.researchTopic.createMany({ data: ranked.slice(0, 10).map((c, i) => toRow(c, i === 0 ? 'SELECTED' : 'CANDIDATE')) })
  }
  if (!top) {
    await notify('no article today', [`${items.length} feed items checked; no new story had coverage from 2+ independent sites.`])
    return { status: 'no-topic' }
  }

  const category = categories.find((c) => c.slug === top.category) ?? categories.find((c) => c.slug === 'technology')!
  try {
    const result = await generateArticle({
      topic: top.title,
      categoryId: category.id,
      authorId: author.id,
      provider: 'local',
      autoPublish: false,
      seedSources: top.items.map((i) => ({ title: i.title, url: i.url })),
    })
    await prisma.researchTopic.updateMany({ where: { day, status: 'SELECTED' }, data: { status: 'WRITTEN', postId: result.postId } })
    await notify(`draft ready — ${top.title}`, [
      `A new draft is waiting for your review: "${top.title}".`,
      `Open https://techsahi.com/admin/posts/${result.postId}/edit to read it, run the review and approve it.`,
    ])
    return { status: 'written', postId: result.postId }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    await prisma.researchTopic.updateMany({ where: { day, status: 'SELECTED' }, data: { status: 'FAILED', note: reason.slice(0, 2000) } })
    await notify('daily article not written', [`Topic: "${top.title}"`, `Reason: ${reason.slice(0, 500)}`])
    logger.warn('daily local article failed', { day, reason })
    return { status: 'failed' }
  }
}
