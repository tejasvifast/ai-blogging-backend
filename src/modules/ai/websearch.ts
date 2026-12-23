import { createHash } from 'node:crypto'
import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { BROWSER_UA } from './factcheck'
import { SKIP_HOSTS, host } from './webpage'

/**
 * Free web search for research (no paid API, TECHSAHI_QUALITY_STANDARDS.md §2). Engines, all
 * keyless unless noted:
 *   bing         Bing results as RSS (direct URLs; `site:` works). Unofficial — may change.
 *   google-news  Google News RSS: who covers a story and when (publisher + date). Its links
 *                are wrapped, so each hit is resolved to the article via a Bing `site:` search.
 *   arxiv        arXiv API (papers).
 *   wikipedia    Wikipedia search (background only, never a primary source).
 *   searxng      Self-hosted SearXNG on this server (SEARXNG_URL), when installed.
 *   ollama       Ollama's web search API (OLLAMA_API_KEY, free account with limits), when set.
 * A hit is only a lead: research must open the page before any claim can come from it.
 * Results are cached for 24h in Redis, engines are throttled, and a failing engine returns
 * nothing instead of failing the research.
 */

export type SearchEngine = 'bing' | 'google-news' | 'arxiv' | 'wikipedia' | 'searxng' | 'ollama'
export type SearchScope = 'web' | 'news' | 'papers'

export interface SearchHit {
  title: string
  url: string
  snippet: string
  engine: SearchEngine
  /** Publisher name and date when the engine states them (Google News, arXiv). */
  publisher?: string
  publishedAt?: string
}

export interface SearchCache {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
}

export interface SearchOptions {
  fetchImpl?: typeof fetch
  /** null = no cache (tests). Default: Redis, 24h. */
  cache?: SearchCache | null
  /** Max hits returned. */
  max?: number
}

const CACHE_TTL_SECONDS = 24 * 3600
/** Minimum gap between two requests to the same engine (be a polite client). */
const MIN_GAP_MS = 1500

const decode = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&rsquo;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const tag = (block: string, name: string) =>
  block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i'))?.[1] ?? ''

const isoOrUndefined = (s: string): string | undefined => {
  const d = new Date(s)
  return s && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined
}

let redisCache: SearchCache | null | undefined
async function defaultCache(): Promise<SearchCache | null> {
  if (redisCache !== undefined) return redisCache
  try {
    const { redis } = await import('../../config/redis')
    redisCache = {
      get: (k) => redis.get(k),
      set: async (k, v) => {
        await redis.set(k, v, 'EX', CACHE_TTL_SECONDS)
      },
    }
  } catch {
    redisCache = null
  }
  return redisCache
}

const lastCall = new Map<SearchEngine, number>()
async function throttle(engine: SearchEngine): Promise<void> {
  const wait = (lastCall.get(engine) ?? 0) + MIN_GAP_MS - Date.now()
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  lastCall.set(engine, Date.now())
}

async function getText(url: string, fetchImpl: typeof fetch, init: RequestInit = {}): Promise<string> {
  const res = await fetchImpl(url, {
    ...init,
    headers: { 'user-agent': BROWSER_UA, 'accept-language': 'en-IN,en;q=0.9', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.text()
}

const items = (xml: string) => xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? []

/** Bing web results via its RSS output. */
export function parseBingRss(xml: string): SearchHit[] {
  return items(xml)
    .map((b) => ({ title: decode(tag(b, 'title')), url: decode(tag(b, 'link')), snippet: decode(tag(b, 'description')).slice(0, 300), engine: 'bing' as const }))
    .filter((h) => /^https?:\/\//.test(h.url) && !/(^|\.)bing\.com$/i.test(host(h.url)))
}

/** Google News RSS: title "Headline - Publisher", publisher homepage in <source url>, a real date. */
export function parseGoogleNewsRss(xml: string): SearchHit[] {
  return items(xml).map((b) => {
    const publisher = decode(tag(b, 'source'))
    const raw = decode(tag(b, 'title'))
    const title = publisher && raw.endsWith(` - ${publisher}`) ? raw.slice(0, -publisher.length - 3) : raw
    const publisherUrl = b.match(/<source[^>]*url="([^"]+)"/i)?.[1] ?? ''
    const publishedAt = isoOrUndefined(decode(tag(b, 'pubDate')))
    return {
      title,
      // Wrapped news.google.com link: resolveNewsHit() finds the article on the publisher's site.
      url: decode(tag(b, 'link')),
      snippet: publisherUrl,
      engine: 'google-news' as const,
      ...(publisher ? { publisher } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    }
  })
}

export function parseArxiv(xml: string): SearchHit[] {
  return (xml.match(/<entry>[\s\S]*?<\/entry>/gi) ?? []).map((b) => {
    const publishedAt = isoOrUndefined(decode(tag(b, 'published')))
    return {
      title: decode(tag(b, 'title')),
      url: decode(tag(b, 'id')).replace(/^http:/, 'https:'),
      snippet: decode(tag(b, 'summary')).slice(0, 300),
      engine: 'arxiv' as const,
      publisher: 'arXiv',
      ...(publishedAt ? { publishedAt } : {}),
    }
  })
}

type EngineFn = (query: string, fetchImpl: typeof fetch) => Promise<SearchHit[]>

const ENGINES: Record<SearchEngine, EngineFn> = {
  bing: async (q, f) => parseBingRss(await getText(`https://www.bing.com/search?format=rss&setlang=en&q=${encodeURIComponent(q)}`, f)),
  'google-news': async (q, f) =>
    parseGoogleNewsRss(await getText(`https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:30d`)}&hl=en-IN&gl=IN&ceid=IN:en`, f)),
  arxiv: async (q, f) =>
    parseArxiv(await getText(`https://export.arxiv.org/api/query?max_results=6&sortBy=relevance&search_query=${encodeURIComponent(`all:${q}`)}`, f)),
  wikipedia: async (q, f) => {
    const json = JSON.parse(
      await getText(`https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=3&srsearch=${encodeURIComponent(q)}`, f),
    ) as { query?: { search?: Array<{ title: string; snippet: string }> } }
    return (json.query?.search ?? []).map((s) => ({
      title: s.title,
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(s.title.replace(/ /g, '_'))}`,
      snippet: decode(s.snippet),
      engine: 'wikipedia' as const,
      publisher: 'Wikipedia',
    }))
  },
  searxng: async (q, f) => {
    const json = JSON.parse(
      await getText(`${env.SEARXNG_URL.replace(/\/$/, '')}/search?format=json&language=en&q=${encodeURIComponent(q)}`, f),
    ) as { results?: Array<{ title?: string; url?: string; content?: string; publishedDate?: string }> }
    return (json.results ?? []).map((r) => {
      const publishedAt = isoOrUndefined(r.publishedDate ?? '')
      return { title: r.title ?? '', url: r.url ?? '', snippet: (r.content ?? '').slice(0, 300), engine: 'searxng' as const, ...(publishedAt ? { publishedAt } : {}) }
    })
  },
  ollama: async (q, f) => {
    const json = JSON.parse(
      await getText('https://ollama.com/api/web_search', f, {
        method: 'POST',
        headers: { authorization: `Bearer ${env.OLLAMA_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: q, max_results: 8 }),
      }),
    ) as { results?: Array<{ title?: string; url?: string; content?: string }> }
    return (json.results ?? []).map((r) => ({ title: r.title ?? '', url: r.url ?? '', snippet: (r.content ?? '').slice(0, 300), engine: 'ollama' as const }))
  },
}

/** Engines that are switched on (SearXNG and Ollama only once configured). */
export function enginesFor(scope: SearchScope): SearchEngine[] {
  if (scope === 'news') return ['google-news', 'bing']
  if (scope === 'papers') return ['arxiv', 'bing']
  return [
    ...(env.SEARXNG_URL ? (['searxng'] as const) : []),
    'bing' as const,
    ...(env.OLLAMA_API_KEY ? (['ollama'] as const) : []),
  ]
}

/** One engine, cached and throttled. Never throws. */
export async function searchEngine(engine: SearchEngine, query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
  const cache = opts.cache === undefined ? await defaultCache() : opts.cache
  const key = `websearch:v1:${engine}:${createHash('sha1').update(query.toLowerCase().trim()).digest('hex')}`
  try {
    const cached = await cache?.get(key)
    if (cached) return JSON.parse(cached) as SearchHit[]
  } catch {
    // cache down: search anyway
  }
  try {
    await throttle(engine)
    const hits = (await ENGINES[engine](query, opts.fetchImpl ?? fetch)).filter((h) => h.title && /^https?:\/\//.test(h.url))
    try {
      await cache?.set(key, JSON.stringify(hits))
    } catch {
      // not cached; fine
    }
    return hits
  } catch (err) {
    logger.warn('search engine failed', { engine, query, error: String(err) })
    return []
  }
}

const canonical = (url: string) => url.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()

/**
 * Search one scope across its engines, merge and dedupe. Google News hits keep their wrapped
 * link; call resolveNewsHit() before reading one.
 */
export async function searchWeb(query: string, scope: SearchScope = 'web', opts: SearchOptions = {}): Promise<SearchHit[]> {
  const results = await Promise.all(
    enginesFor(scope).map((e) => searchEngine(e, scope === 'papers' && e === 'bing' ? `${query} research paper` : query, opts)),
  )
  const seen = new Set<string>()
  const out: SearchHit[] = []
  for (const hit of results.flat()) {
    const key = hit.engine === 'google-news' ? `${hit.publisher}|${hit.title}`.toLowerCase() : canonical(hit.url)
    if (seen.has(key) || (hit.engine !== 'google-news' && SKIP_HOSTS.test(host(hit.url)))) continue
    seen.add(key)
    out.push(hit)
  }
  return out.slice(0, opts.max ?? 12)
}

/**
 * The article behind a Google News hit: search the publisher's site for the headline and take
 * the first result on that site. Null when it can't be found (the hit is then not used).
 */
export async function resolveNewsHit(hit: SearchHit, opts: SearchOptions = {}): Promise<SearchHit | null> {
  if (hit.engine !== 'google-news') return hit
  const site = host(hit.snippet)
  if (!site || SKIP_HOSTS.test(site)) return null
  const words = hit.title.replace(/["“”]/g, '').split(/\s+/).slice(0, 14).join(' ')
  const found = (await searchEngine('bing', `site:${site} ${words}`, opts)).find((h) => host(h.url).endsWith(site))
  return found
    ? { ...found, engine: 'google-news', ...(hit.publisher ? { publisher: hit.publisher } : {}), ...(hit.publishedAt ? { publishedAt: hit.publishedAt } : {}) }
    : null
}

/** Distinct publishers covering a story in Google News (last 30 days) — a reader-interest signal. */
export async function newsCoverage(title: string, opts: SearchOptions = {}): Promise<{ publishers: string[]; hits: SearchHit[] }> {
  const hits = await searchEngine('google-news', title.replace(/["“”]/g, '').slice(0, 120), opts)
  const publishers = [...new Set(hits.map((h) => h.publisher ?? host(h.snippet)).filter(Boolean))]
  return { publishers, hits }
}
