import type { Prisma } from '@prisma/client'
import { prisma } from '../../../config/database'
import { env } from '../../../config/env'
import { logger } from '../../../config/logger'
import { sendEmail } from '../../../utils/email'
import { generateArticle } from '../../ai/ai.service'
import { isNearDuplicate } from '../../../utils/text'
import { fetchFeeds, rankTopics, relatedLinks, type TopicCandidate } from '../../ai/research.local'
import { newsCoverage } from '../../ai/websearch'
import { topicTerms } from '../../ai/research.web'
import { host } from '../../ai/webpage'

/**
 * Daily articles (DAILY_ARTICLES): find the best-covered tech stories in free official feeds,
 * research each on the local model, write it (WRITER_PROVIDER), review and cross-check it on the
 * local model. With DAILY_AUTO_PUBLISH an article that passes is scheduled for the next
 * publishing slot; anything else stays a DRAFT. Only passing articles count toward the target,
 * so the run keeps trying topics; a re-run the same day (the morning catch-up) only fills what's
 * missing. One summary email per run.
 */
const NOTIFY_TO = 'tejasvi.fast@gmail.com'
/** Extra topics tried when research fails (research is free; only writing may cost). */
const MAX_EXTRA_TOPICS = 8
/** Stop starting new articles after this long, so CPU work stays in the night window. */
const MAX_RUN_HOURS = 6
/** Candidates checked for news coverage (one free Google News query each). */
const COVERAGE_CHECKS = 12

/** Publishing times (IST hours) for articles that pass. */
const SLOTS_IST = [9, 13, 18]
const IST_MS = 5.5 * 3600e3

const istDay = (d = new Date()) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10)
const istTime = (d = new Date()) => new Date(d.getTime() + IST_MS).toISOString().slice(11, 16)

/**
 * When the next passing article goes live: the first free 09:00 / 13:00 / 18:00 IST slot still
 * ahead today; once those are taken or past, two hours after the latest one taken (or now).
 */
export function nextPublishSlot(now: Date, taken: Date[]): Date {
  const midnightIst = Date.parse(`${istDay(now)}T00:00:00Z`) - IST_MS
  const soon = now.getTime() + 10 * 60e3
  const near = (t: number) => taken.some((d) => Math.abs(d.getTime() - t) < 90 * 60e3)
  for (const h of SLOTS_IST) {
    const t = midnightIst + h * 3600e3
    if (t > soon && !near(t)) return new Date(t)
  }
  return new Date(Math.max(soon, ...taken.map((d) => d.getTime() + 2 * 3600e3)))
}

async function notify(subject: string, lines: string[]): Promise<void> {
  await sendEmail({
    to: NOTIFY_TO,
    subject: `TechSahi: ${subject}`,
    html: lines.map((l) => `<p>${l.replace(/</g, '&lt;')}</p>`).join(''),
    text: lines.join('\n'),
  })
}

/**
 * Worth ~30 minutes of research: a specific title (3+ distinctive words — "Animating worlds"
 * isn't searchable) covered by 2+ independent sites, since research needs facts confirmed by
 * two publishers. With web research the coverage comes from Google News; an official post
 * nobody else covered usually fails research.
 */
export function researchable(c: TopicCandidate, coverage: number): boolean {
  if (topicTerms(c.title).length < 3) return false
  return env.WEB_RESEARCH ? c.domains >= 2 || coverage >= 2 : c.domains >= 2 || c.official
}

/** One run at a time: the night run may still be going when the morning catch-up fires. */
let running = false

export async function runDailyLocalArticle(): Promise<{ status: string; written: string[] }> {
  if (running) {
    logger.info('daily articles already running — skipping this run')
    return { status: 'skipped', written: [] }
  }
  running = true
  try {
    return await writeDailyArticles()
  } finally {
    running = false
  }
}

async function writeDailyArticles(): Promise<{ status: string; written: string[] }> {
  const day = istDay()
  const target = env.DAILY_ARTICLES
  // Topics still "in progress" belong to a run that was stopped (restart or deploy) — only one
  // run goes at a time. Mark them, so they aren't shown as running; they can be tried again.
  const { count: interrupted } = await prisma.researchTopic.updateMany({
    where: { day, status: 'SELECTED' },
    data: { status: 'INTERRUPTED', note: 'interrupted — the server restarted during this topic' },
  })
  if (interrupted) logger.info('marked topics of a stopped run as interrupted', { day, interrupted })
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
    prisma.researchTopic.findMany({ where: { day, status: { in: ['WRITTEN', 'HELD', 'FAILED'] } }, select: { title: true } }),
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
    .filter((c) => researchable(c, coverage.get(c) ?? 0))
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
  const held: string[] = []
  const failures: string[] = []
  const writtenTitles: string[] = []
  const deadline = Date.now() + MAX_RUN_HOURS * 3600e3
  for (const candidate of ranked.slice(0, target - doneToday + MAX_EXTRA_TOPICS)) {
    if (written.length + doneToday >= target || Date.now() > deadline) break
    // Two stories the same day must not target the same search intent.
    if (writtenTitles.some((t) => isNearDuplicate(t, candidate.title, 0.4))) continue
    const row = await rowFor(candidate)
    const category = categories.find((c) => c.slug === candidate.category) ?? categories.find((c) => c.slug === 'technology')!
    const slot = env.DAILY_AUTO_PUBLISH
      ? nextPublishSlot(
          new Date(),
          (
            await prisma.post.findMany({
              where: { status: 'SCHEDULED', scheduledFor: { gte: new Date() } },
              select: { scheduledFor: true },
            })
          ).map((p) => p.scheduledFor!),
        )
      : null
    try {
      const result = await generateArticle({
        topic: candidate.title,
        categoryId: category.id,
        authorId: author.id,
        // Writing provider (WRITER_PROVIDER); research and checks stay on the local model.
        provider: env.WRITER_PROVIDER || 'local',
        autoPublish: false,
        // Passing articles go live at their slot without an editor (DAILY_AUTO_PUBLISH).
        requireEditor: !env.DAILY_AUTO_PUBLISH,
        ...(slot ? { scheduledFor: slot } : {}),
        // Current step on the topic's row (admin → Server activity).
        onStage: (step) => {
          void prisma.researchTopic
            .update({ where: { id: row.id }, data: { note: `${step} (since ${istTime()} IST)` } })
            .catch(() => undefined)
        },
        seedSources: [
          ...candidate.items.map((i) => ({ title: i.title, url: i.url, kind: i.feed.official ? ('official' as const) : ('news' as const) })),
          // Web research follows a page's links itself; the feed-only research needs them up front.
          ...(env.WEB_RESEARCH ? [] : await relatedLinks((candidate.items.find((i) => i.feed.official) ?? candidate.items[0]!).url)),
        ],
        officialHosts: candidate.items.filter((i) => i.feed.official).map((i) => host(i.url)),
      })
      const passed = result.reviewStatus === 'PASS'
      await prisma.researchTopic.update({
        where: { id: row.id },
        data: {
          status: passed ? 'WRITTEN' : 'HELD',
          postId: result.postId,
          note: passed
            ? result.status === 'SCHEDULED' && slot
              ? `passed — goes live ${istDay(slot)} ${istTime(slot)} IST`
              : 'passed'
            : `review: ${result.reviewStatus}`,
        },
      })
      const link = `"${candidate.title}" — https://techsahi.com/admin/posts/${result.postId}/edit`
      if (passed) {
        written.push(result.status === 'SCHEDULED' && slot ? `${link} (goes live ${slot.toISOString()})` : link)
        writtenTitles.push(candidate.title)
      } else {
        held.push(`${link} (${result.reviewStatus})`)
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      await prisma.researchTopic.update({ where: { id: row.id }, data: { status: 'FAILED', note: reason.slice(0, 2000) } })
      failures.push(`"${candidate.title}": ${reason.slice(0, 200)}`)
      logger.warn('daily article topic failed', { day, topic: candidate.title, reason })
      // A billing/auth problem won't fix itself on the next topic.
      if (/credit balance|api[- ]key|authentication|permission/i.test(reason)) break
    }
  }

  const total = written.length + doneToday
  await notify(
    written.length
      ? `${written.length} article(s) passed${env.DAILY_AUTO_PUBLISH ? ' and scheduled' : ''}${total < target ? ` (${total}/${target} today)` : ''}`
      : 'no article passed today',
    [
      ...(written.length
        ? [env.DAILY_AUTO_PUBLISH ? 'Passed every check and scheduled to go live:' : 'Passed — waiting for your approval:', ...written]
        : []),
      ...(held.length ? ['Held as drafts (did not pass the review or cross-check):', ...held] : []),
      ...(failures.length ? ['Not written:', ...failures] : []),
    ],
  )
  return { status: written.length ? 'written' : 'failed', written }
}
