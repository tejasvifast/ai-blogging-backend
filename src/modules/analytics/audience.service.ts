import { prisma } from '../../config/database'
import { env } from '../../config/env'
import { redis } from '../../config/redis'
import { logger } from '../../config/logger'
import { getClient, isGaConfigured, mapReportRows, num, str } from './analytics.service'
import {
  fetchSearchQueries,
  isSearchConsoleConfigured,
  type SearchQueryRow,
} from './searchConsole'

/** Target markets: their readers count TARGET_WEIGHT× everyone else's. */
const TARGET_GA_COUNTRIES = new Set(['United States', 'United Kingdom'])
const TARGET_GSC_COUNTRIES = ['usa', 'gbr']
export const TARGET_WEIGHT = 3

const CACHE_KEY = 'audience:insights'
const CACHE_TTL_SECONDS = 60 * 60
const DAYS = 90

export interface AudiencePost {
  slug: string
  title: string
  category: string
  usUkViews: number
  otherViews: number
  score: number
}

export interface AudienceCategory {
  name: string
  slug: string
  usUkViews: number
  otherViews: number
  score: number
}

export interface AudienceInsights {
  generatedAt: string
  sources: { ga: boolean; searchConsole: boolean }
  posts: AudiencePost[]
  categories: AudienceCategory[]
  queries: SearchQueryRow[]
  hasData: boolean
}

/** One GA row: views of a page path from one country. */
export interface CountryPageViews {
  country: string
  path: string
  views: number
}

type PostInfo = { slug: string; title: string; category: { name: string; slug: string } }

/**
 * Roll GA country × page views up to posts and categories, weighting US/UK
 * readers TARGET_WEIGHT× higher. Paths that aren't current posts are dropped.
 */
export function scoreAudience(
  rows: CountryPageViews[],
  posts: PostInfo[],
): { posts: AudiencePost[]; categories: AudienceCategory[] } {
  const bySlug = new Map(posts.map((p) => [p.slug, p]))
  const postTotals = new Map<string, AudiencePost>()

  for (const row of rows) {
    const slug = row.path.match(/^\/blog\/([^/?#]+)/)?.[1]
    const post = slug ? bySlug.get(slug) : undefined
    if (!post) continue
    const entry = postTotals.get(post.slug) ?? {
      slug: post.slug,
      title: post.title,
      category: post.category.name,
      usUkViews: 0,
      otherViews: 0,
      score: 0,
    }
    if (TARGET_GA_COUNTRIES.has(row.country)) entry.usUkViews += row.views
    else entry.otherViews += row.views
    postTotals.set(post.slug, entry)
  }

  const scoredPosts = [...postTotals.values()]
    .map((p) => ({ ...p, score: TARGET_WEIGHT * p.usUkViews + p.otherViews }))
    .sort((a, b) => b.score - a.score)

  const catTotals = new Map<string, AudienceCategory>()
  for (const p of scoredPosts) {
    const cat = bySlug.get(p.slug)!.category
    const entry = catTotals.get(cat.slug) ?? { ...cat, usUkViews: 0, otherViews: 0, score: 0 }
    entry.usUkViews += p.usUkViews
    entry.otherViews += p.otherViews
    entry.score += p.score
    catTotals.set(cat.slug, entry)
  }

  return {
    posts: scoredPosts,
    categories: [...catTotals.values()].sort((a, b) => b.score - a.score),
  }
}

async function fetchCountryPageViews(): Promise<CountryPageViews[]> {
  const [report] = await getClient().runReport({
    property: `properties/${env.GA4_PROPERTY_ID}`,
    dateRanges: [{ startDate: `${DAYS - 1}daysAgo`, endDate: 'today' }],
    dimensions: [{ name: 'country' }, { name: 'pagePath' }],
    metrics: [{ name: 'screenPageViews' }],
    dimensionFilter: {
      filter: { fieldName: 'pagePath', stringFilter: { matchType: 'BEGINS_WITH', value: '/blog/' } },
    },
    orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }],
    limit: 1000,
  })
  return mapReportRows(report, ['country', 'pagePath'], ['screenPageViews']).map((r) => ({
    country: str(r, 'country'),
    path: str(r, 'pagePath'),
    views: num(r, 'screenPageViews'),
  }))
}

async function buildInsights(): Promise<AudienceInsights> {
  const ga = isGaConfigured()
  const gsc = isSearchConsoleConfigured()

  const [rows, queries] = await Promise.all([
    ga
      ? fetchCountryPageViews().catch((err: Error) => {
          logger.warn('audience: GA report failed', { message: err.message })
          return []
        })
      : Promise.resolve([]),
    gsc
      ? fetchSearchQueries(TARGET_GSC_COUNTRIES, DAYS).catch((err: Error) => {
          logger.warn('audience: Search Console query failed', { message: err.message })
          return []
        })
      : Promise.resolve([]),
  ])

  const posts = rows.length
    ? await prisma.post.findMany({
        where: { status: 'PUBLISHED' },
        select: { slug: true, title: true, category: { select: { name: true, slug: true } } },
      })
    : []
  const scored = scoreAudience(rows, posts)

  return {
    generatedAt: new Date().toISOString(),
    sources: { ga, searchConsole: gsc },
    ...scored,
    queries,
    hasData: scored.posts.some((p) => p.usUkViews > 0) || queries.length > 0,
  }
}

/**
 * Which posts, categories and searches bring US/UK readers (GA + Search
 * Console, last 90 days), cached for an hour. Never throws: a failing source
 * just comes back empty, so topic research can always call it.
 */
export async function getAudienceInsights(): Promise<AudienceInsights> {
  try {
    const cached = await redis.get(CACHE_KEY)
    if (cached) return JSON.parse(cached) as AudienceInsights
  } catch (err) {
    logger.warn('audience cache read failed', { message: (err as Error).message })
  }

  const insights = await buildInsights()
  redis.set(CACHE_KEY, JSON.stringify(insights), 'EX', CACHE_TTL_SECONDS).catch((err: Error) => {
    logger.warn('audience cache write failed', { message: err.message })
  })
  return insights
}

/**
 * Compact text block for research prompts: what already works with US/UK
 * readers. Empty string when there's nothing to say.
 */
export function formatAudienceForPrompt(insights: AudienceInsights): string {
  const posts = insights.posts.filter((p) => p.usUkViews > 0).slice(0, 10)
  const categories = insights.categories.filter((c) => c.usUkViews > 0).slice(0, 5)
  const queries = insights.queries.slice(0, 15)
  if (!posts.length && !categories.length && !queries.length) return ''

  const lines = ['WHAT ALREADY WORKS WITH US/UK READERS (last 90 days):']
  if (posts.length) {
    lines.push('Posts US/UK readers read most:')
    posts.forEach((p) => lines.push(`  • ${p.title} (${p.category}, ${p.usUkViews} US/UK views)`))
  }
  if (categories.length) {
    lines.push(`Strongest categories: ${categories.map((c) => c.name).join(', ')}`)
  }
  if (queries.length) {
    lines.push('Google searches in the US/UK that showed this blog:')
    queries.forEach((q) =>
      lines.push(`  • "${q.query}" (${q.country.toUpperCase()}, ${q.impressions} impressions, avg position ${q.position})`),
    )
  }
  lines.push(
    'Propose fresh angles close to these interests and searches. Do not repeat these posts.',
  )
  return lines.join('\n')
}
