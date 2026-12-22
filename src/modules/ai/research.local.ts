import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { extractJson } from '../../utils/json'
import { isNearDuplicate } from '../../utils/text'
import { fetchPageText } from './factcheck'
import { generate } from './providers'
import { dateContext } from './prompts/system'
import { normaliseFactSheet, sameCompany, type ResearchResult, type ResearchSource } from './research'

/**
 * ₹0 research for the local model (TECHSAHI_QUALITY_STANDARDS.md §2).
 * No paid search API: topics come from free official feeds and APIs, and the article's
 * sources are pages we download ourselves. The local model extracts facts with verbatim
 * quotes; a fact is kept only when its quote really appears in the text we fetched.
 */

export type FeedCategory = 'technology' | 'coding-and-tech' | 'gadgets'

export interface Feed {
  name: string
  url: string
  category: FeedCategory
  /** Official company/government source (preferred) vs. established publication. */
  official: boolean
}

/** Free, public RSS/Atom feeds. Unreachable feeds are skipped, never retried in a loop. */
export const FEEDS: Feed[] = [
  { name: 'Google', url: 'https://blog.google/rss/', category: 'technology', official: true },
  { name: 'Google Developers', url: 'https://developers.googleblog.com/feeds/posts/default', category: 'coding-and-tech', official: true },
  { name: 'Android Developers', url: 'https://android-developers.googleblog.com/feeds/posts/default', category: 'coding-and-tech', official: true },
  { name: 'Microsoft', url: 'https://blogs.microsoft.com/feed/', category: 'technology', official: true },
  { name: 'Apple Newsroom', url: 'https://www.apple.com/newsroom/rss-feed.rss', category: 'gadgets', official: true },
  { name: 'OpenAI', url: 'https://openai.com/news/rss.xml', category: 'technology', official: true },
  { name: 'GitHub Blog', url: 'https://github.blog/feed/', category: 'coding-and-tech', official: true },
  { name: 'Node.js', url: 'https://nodejs.org/en/feed/blog.xml', category: 'coding-and-tech', official: true },
  { name: 'Python Insider', url: 'https://blog.python.org/feeds/posts/default', category: 'coding-and-tech', official: true },
  { name: 'AWS News', url: 'https://aws.amazon.com/blogs/aws/feed/', category: 'coding-and-tech', official: true },
  { name: 'Cloudflare', url: 'https://blog.cloudflare.com/rss/', category: 'coding-and-tech', official: true },
  { name: 'CISA Advisories', url: 'https://www.cisa.gov/cybersecurity-advisories/all.xml', category: 'technology', official: true },
  { name: 'Samsung Newsroom India', url: 'https://news.samsung.com/in/feed', category: 'gadgets', official: true },
  { name: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/index', category: 'technology', official: false },
  { name: 'The Verge', url: 'https://www.theverge.com/rss/index.xml', category: 'gadgets', official: false },
  { name: 'TechCrunch', url: 'https://techcrunch.com/feed/', category: 'technology', official: false },
]

export interface FeedItem {
  title: string
  url: string
  publishedAt: Date | null
  summary: string
  feed: Feed
}

const UA = 'Mozilla/5.0 (compatible; TechSahiResearch/1.0; +https://techsahi.com/about)'
const decode = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&rsquo;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()

/** Parse RSS 2.0 and Atom without dependencies. */
export function parseFeed(xml: string, feed: Feed): FeedItem[] {
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>|<entry[\s>][\s\S]*?<\/entry>/gi) ?? []
  return blocks
    .map((b) => {
      const tag = (name: string) => b.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i'))?.[1] ?? ''
      const link =
        decode(tag('link')) || b.match(/<link[^>]*href="([^"]+)"/i)?.[1] || decode(tag('guid'))
      const date = decode(tag('pubDate') || tag('published') || tag('updated') || tag('dc:date'))
      const parsed = date ? new Date(date) : null
      return {
        title: decode(tag('title')),
        url: link.trim(),
        publishedAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed : null,
        summary: decode(tag('description') || tag('summary') || tag('content')).slice(0, 600),
        feed,
      }
    })
    .filter((i) => i.title && /^https?:\/\//.test(i.url))
}

export async function fetchFeeds(feeds: Feed[] = FEEDS): Promise<FeedItem[]> {
  const results = await Promise.all(
    feeds.map(async (feed) => {
      try {
        const res = await fetch(feed.url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20_000) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return parseFeed(await res.text(), feed)
      } catch (err) {
        logger.warn('feed unavailable', { feed: feed.name, error: String(err) })
        return []
      }
    }),
  )
  return results.flat()
}

export interface TopicCandidate {
  title: string
  category: FeedCategory
  items: FeedItem[]
  /** Distinct sites covering it. */
  domains: number
  official: boolean
  score: number
}

const host = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, '')
  } catch {
    return u
  }
}

/**
 * Group recent feed items into stories, drop ones TechSahi already covers, and rank:
 * independent coverage (distinct sites), an official source, and recency.
 */
/** Feed items that aren't useful TechSahi topics: philanthropy, ads/marketing tips, promos. */
const NOT_A_TOPIC =
  /google\.org|\bgoogle ads\b|ads campaign|lead (volume|quality)|marketing|advertis|philanthrop|donat|grant(s)? to|charity|nonprofit|scholarship|holiday|gift guide|deal(s)?\b|% off|through (january|february|march|april|may|june|july|august|september|october|november|december) \d|year in review|customer stor|case study|webinar|podcast|episode/i

export function rankTopics(items: FeedItem[], existingTitles: string[], now = new Date(), maxAgeDays = 4): TopicCandidate[] {
  const recent = items
    .filter((i) => !i.publishedAt || now.getTime() - i.publishedAt.getTime() < maxAgeDays * 864e5)
    .filter((i) => !NOT_A_TOPIC.test(i.title))
  const groups: FeedItem[][] = []
  for (const item of recent) {
    const g = groups.find((grp) => grp.some((x) => isNearDuplicate(x.title, item.title, 0.3)))
    if (g) g.push(item)
    else groups.push([item])
  }
  return groups
    .map((g) => {
      const lead = g.find((i) => i.feed.official) ?? g[0]!
      const domains = new Set(g.map((i) => host(i.url))).size
      const newest = Math.max(...g.map((i) => i.publishedAt?.getTime() ?? 0))
      const ageDays = newest ? (now.getTime() - newest) / 864e5 : maxAgeDays
      const official = g.some((i) => i.feed.official)
      return {
        title: lead.title,
        category: lead.feed.category,
        items: g,
        domains,
        official,
        score: domains * 3 + (official ? 4 : 0) + Math.max(0, maxAgeDays - ageDays),
      }
    })
    .filter((c) => !existingTitles.some((t) => isNearDuplicate(c.title, t, 0.5)))
    .sort((a, b) => b.score - a.score)
}

/** Hosts that are never useful as a second source (social, sharing, tracking, stores). */
const SKIP_LINK_HOSTS =
  /(^|\.)(twitter\.com|x\.com|facebook\.com|linkedin\.com|instagram\.com|youtube\.com|youtu\.be|reddit\.com|t\.co|bit\.ly|tiktok\.com|pinterest\.com|whatsapp\.com|feedburner\.com|doubleclick\.net|google-analytics\.com|amazon\.[a-z.]+|flipkart\.com|apps\.apple\.com|play\.google\.com)$/i

/**
 * Pages on other sites that an article links to (docs, GitHub, partner announcements) —
 * independent second sources for a story only one feed covers. The research step still has
 * to confirm facts on 2+ sites, so these only help when they really state the facts.
 */
export async function relatedLinks(url: string, max = 3): Promise<ResearchSource[]> {
  try {
    const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20_000) })
    if (!res.ok) return []
    const html = await res.text()
    const own = host(url)
    const seen = new Set<string>()
    const out: ResearchSource[] = []
    for (const m of html.matchAll(/<a\s[^>]*href="(https?:\/\/[^"#]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const link = m[1]!.replace(/&amp;/g, '&')
      const h = host(link)
      // Skip the same company (blog.google ↔ developers.google.com share "google") and noise.
      if (sameCompany(h, own) || SKIP_LINK_HOSTS.test(h) || seen.has(h)) continue
      const text = decode(m[2]!)
      if (text.length < 4) continue
      seen.add(h)
      out.push({ title: text.slice(0, 120), url: link })
      if (out.length >= max) break
    }
    return out
  } catch {
    return []
  }
}

const MAX_SOURCES = 4
/** Page text per source sent to the model (keeps prompts inside the local context window). */
const MAX_CHARS_PER_SOURCE = 6000

function extractPrompt(topic: string, url: string, text: string): string {
  return `${dateContext()}
Topic: "${topic}"
Source: ${url}

SOURCE TEXT (the only material you may use):
"""
${text}
"""

List the specific, verifiable facts in the SOURCE TEXT that matter for an article on the topic.
For each fact copy an exact quote (8–30 words) from the source text that states it — character for character.
Never add anything not in the source text. Reply with ONLY JSON:
{"facts":[{"claim":"…","evidence":"exact quote","kind":"spec"|"price"|"benchmark"|"statistic"|"date"|"event"|"general","date":""}]}`
}

function briefPrompt(topic: string, facts: string): string {
  return `${dateContext()}
Topic: "${topic}"
Verified facts:
${facts}

Plan an article for TechSahi (readers in India, the US and the UK). Reply with ONLY JSON:
{"articleType":"news"|"explainer"|"tutorial"|"comparison","brief":{"objective":"…","audience":"…","searchIntent":"what a reader searching this wants answered","originalValue":"what the article adds beyond the sources (example, checklist, comparison, India details)","mustAvoid":["claims to avoid because the facts don't support them"]},"misconceptions":[],"uncertainties":[],"gaps":["important things the facts don't cover"]}`
}

/**
 * Research a topic from given source pages (feed items, campaign sources) with the local
 * model. Never throws; `sheet: null` + reason when there isn't enough verified material.
 */
export async function researchTopicLocal(args: {
  topic: string
  angle?: string
  seedSources?: ResearchSource[]
}): Promise<ResearchResult> {
  const model = env.LOCAL_AI_HELPER_MODEL || env.LOCAL_AI_MODEL
  const pageTexts = new Map<string, string>()
  const sources: ResearchSource[] = []
  const empty = { pageTexts, cost: 0, searches: 0, fetches: 0, model }
  const seeds = [...new Map((args.seedSources ?? []).map((s) => [s.url, s])).values()].slice(0, MAX_SOURCES)
  if (seeds.length < 2) {
    return { sheet: null, unavailableReason: 'fewer than 2 source pages to research from', ...empty }
  }

  const facts: unknown[] = []
  let fetches = 0
  for (const seed of seeds) {
    const page = await fetchPageText(seed.url)
    fetches += 1
    if (page.status !== 'ok') continue
    pageTexts.set(seed.url, page.text)
    sources.push(seed)
    try {
      const res = await generate({
        provider: 'local',
        model,
        messages: [{ role: 'user', content: extractPrompt(args.topic, seed.url, page.text.slice(0, MAX_CHARS_PER_SOURCE)) }],
        maxTokens: 900,
        temperature: 0.1,
      })
      const json = extractJson<{ facts?: Array<Record<string, unknown>> }>(res.text)
      for (const f of json.facts ?? []) facts.push({ ...f, source: seed.url })
    } catch (err) {
      logger.warn('local fact extraction failed', { url: seed.url, error: String(err) })
    }
  }

  // Quotes are checked against our own fetched text inside normaliseFactSheet; keep only verified ones.
  const draft = normaliseFactSheet({ facts, articleType: 'explainer' }, sources, pageTexts)
  const verified = draft?.facts.filter((f) => f.evidenceVerified) ?? []
  if (verified.length < 3) {
    return { sheet: null, unavailableReason: `only ${verified.length} quote-verified fact(s) from the source pages`, ...empty, fetches }
  }

  let planned: Record<string, unknown> = {}
  try {
    const res = await generate({
      provider: 'local',
      model,
      messages: [{ role: 'user', content: briefPrompt(args.topic + (args.angle ? ` — ${args.angle}` : ''), verified.map((f) => `- ${f.claim} (${f.source})`).join('\n')) }],
      maxTokens: 700,
      temperature: 0.2,
    })
    planned = extractJson<Record<string, unknown>>(res.text)
  } catch (err) {
    logger.warn('local research brief failed', { topic: args.topic, error: String(err) })
  }

  const sheet = normaliseFactSheet(
    { ...planned, facts: verified.map((f) => ({ ...f, source: f.source })) },
    sources,
    pageTexts,
  )
  logger.info('local research done', { topic: args.topic, model, fetches, verifiedFacts: verified.length })
  return sheet
    ? { sheet, pageTexts, cost: 0, searches: 0, fetches, model }
    : { sheet: null, unavailableReason: 'research brief unusable', ...empty, fetches }
}
