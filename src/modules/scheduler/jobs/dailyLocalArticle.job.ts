import type { Prisma } from '@prisma/client'
import { prisma } from '../../../config/database'
import { env } from '../../../config/env'
import { logger } from '../../../config/logger'
import { sendEmail } from '../../../utils/email'
import { generateArticle } from '../../ai/ai.service'
import { isNearDuplicate } from '../../../utils/text'
import { fetchFeeds, rankTopics, relatedLinks, type TopicCandidate } from '../../ai/research.local'
import { newsCoverage } from '../../ai/websearch'
import { host } from '../../ai/webpage'

/**
 * Daily articles (DAILY_ARTICLES, 3–5): find the best-covered tech stories in free official
 * feeds, research each from those pages on the local model, write it (WRITER_PROVIDER), review
 * it, and save it as a DRAFT for the editor. One summary email per run. Jobs aren't retried;
 * a re-run the same day only fills what's missing.
 */
const NOTIFY_TO = 'tejasvi.fast@gmail.com'
/** Extra topics tried when research fails (research is free; only writing may cost). */
const MAX_EXTRA_TOPICS = 4
/** Stop starting new articles after this long, so CPU work stays in the night window. */
const MAX_RUN_HOURS = 4
/** Candidates checked for news coverage (one free Google News query each). */
const COVERAGE_CHECKS = 12

const istDay = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10)

async function notify(subject: string, lines: string[]): Promise<void> {
  await sendEmail({
    to: NOTIFY_TO,
    subject: `TechSahi: ${subject}`,
    html: lines.map((l) => `<p>${l.replace(/</g, '&lt;')}</p>`).join(''),
    text: lines.join('\n'),
  })
}

export async function runDailyLocalArticle(): Promise<{ status: string; written: string[] }> {
  const day = istDay()
  const target = env.DAILY_ARTICLES
  const doneToday = await prisma.researchTopic.count({ where: { day, status: 'WRITTEN' } })
  if (doneToday >= target) {
    logger.info('daily articles already written today — skipping', { day, doneToday })
    return { status: 'skipped', written: [] }
  }

  const [items, existing, author, categories, tried] = await Promise.all([
    fetchFeeds(),
    prisma.post.findMany({ where: { status: { not: 'ARCHIVED' } }, select: { title: true } }),
    prisma.user.findFirst({
      where: { email: { in: env.ADMIN_EMAILS }, posts: { some: {} } },
      select: { id: true },
    }),
    prisma.category.findMany({ select: { id: true, slug: true } }),
    prisma.researchTopic.findMany({ where: { day, status: { in: ['WRITTEN', 'FAILED'] } }, select: { title: true } }),
  ])
  if (!author) throw new Error('No admin author found for daily articles')

  // Need at least two independent sites, so no article rests on a single page. Skip topics
  // already tried today (a manual re-run continues where the night run stopped).
  const triedTitles = new Set(tried.map((t) => t.title))
  const fresh = rankTopics(items, existing.map((p) => p.title))
    .filter((c) => !triedTitles.has(c.title.slice(0, 300)))
    .slice(0, COVERAGE_CHECKS)
  // Reader interest: how many publishers cover the story in Google News (free, no model).
  const coverage = new Map<TopicCandidate, number>()
  if (env.WEB_RESEARCH) {
    for (const c of fresh) coverage.set(c, (await newsCoverage(c.title)).publishers.length)
  }
  const interest = (c: TopicCandidate) => c.score + Math.min(coverage.get(c) ?? 0, 10)
  const ranked = fresh
    // Covered by 2+ sites (feeds or news), or announced by an official source (research still
    // needs facts confirmed on several pages, one of them primary).
    .filter((c) => c.domains >= 2 || c.official || (coverage.get(c) ?? 0) >= 3)
    .sort((a, b) => interest(b) - interest(a))
  if (!ranked.length) {
    await notify('no new article today', [`${items.length} feed items checked; no new official announcement or multi-site story was found.`])
    return { status: 'no-topic', written: [] }
  }

  const rowFor = async (c: TopicCandidate) =>
    prisma.researchTopic.create({
      data: {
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
        score: interest(c),
        status: 'SELECTED',
      },
      select: { id: true },
    })

  // Research is free, so failed topics are skipped for the next one; the paid writer only runs
  // after research passes. Each article is written, reviewed and saved before the next starts.
  const written: string[] = []
  const failures: string[] = []
  const writtenTitles: string[] = []
  const deadline = Date.now() + MAX_RUN_HOURS * 3600e3
  for (const candidate of ranked.slice(0, target - doneToday + MAX_EXTRA_TOPICS)) {
    if (written.length + doneToday >= target || Date.now() > deadline) break
    // Two stories the same day must not target the same search intent.
    if (writtenTitles.some((t) => isNearDuplicate(t, candidate.title, 0.4))) continue
    const row = await rowFor(candidate)
    const category = categories.find((c) => c.slug === candidate.category) ?? categories.find((c) => c.slug === 'technology')!
    try {
      const result = await generateArticle({
        topic: candidate.title,
        categoryId: category.id,
        authorId: author.id,
        // Writing provider (WRITER_PROVIDER); research and checks stay on the local model.
        provider: env.WRITER_PROVIDER || 'local',
        autoPublish: false,
        seedSources: [
          ...candidate.items.map((i) => ({ title: i.title, url: i.url, kind: i.feed.official ? ('official' as const) : ('news' as const) })),
          // Web research follows a page's links itself; the feed-only research needs them up front.
          ...(env.WEB_RESEARCH ? [] : await relatedLinks((candidate.items.find((i) => i.feed.official) ?? candidate.items[0]!).url)),
        ],
        officialHosts: candidate.items.filter((i) => i.feed.official).map((i) => host(i.url)),
      })
      await prisma.researchTopic.update({ where: { id: row.id }, data: { status: 'WRITTEN', postId: result.postId } })
      written.push(`"${candidate.title}" — https://techsahi.com/admin/posts/${result.postId}/edit`)
      writtenTitles.push(candidate.title)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      await prisma.researchTopic.update({ where: { id: row.id }, data: { status: 'FAILED', note: reason.slice(0, 2000) } })
      failures.push(`"${candidate.title}": ${reason.slice(0, 200)}`)
      logger.warn('daily article topic failed', { day, topic: candidate.title, reason })
      // A billing/auth problem won't fix itself on the next topic.
      if (/credit balance|api[- ]key|authentication|permission/i.test(reason)) break
    }
  }

  await notify(
    written.length ? `${written.length} draft(s) ready for review` : 'no article written today',
    [
      ...(written.length ? ['Drafts waiting for your review and approval:', ...written] : []),
      ...(failures.length ? ['Not written:', ...failures] : []),
    ],
  )
  return { status: written.length ? 'written' : 'failed', written }
}
