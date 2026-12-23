import type { JSDOM as JSDOMType } from 'jsdom'
import { BROWSER_UA, htmlToText, type PageText } from './factcheck'
import { sameCompany } from './research'

/**
 * Reading one web page for research (TECHSAHI_QUALITY_STANDARDS.md §2): the article text
 * (Mozilla Readability), who published it and when (JSON-LD, meta tags, <time>), and the
 * links inside the article so research can follow references to the original source.
 * A search snippet is never a source — only a page read here can be cited.
 */

/** What kind of source a page is. The first four are primary sources. */
export type SourceKind =
  | 'government'
  | 'research'
  | 'standards'
  | 'official'
  | 'news'
  | 'reference'
  | 'other'

export const PRIMARY_KINDS: SourceKind[] = ['government', 'research', 'standards', 'official']

export interface WebPage {
  status: PageText['status']
  url: string
  /** Address after redirects. */
  finalUrl: string
  title: string
  siteName?: string
  author?: string
  /** ISO dates, only when the page states them. */
  publishedAt?: string
  modifiedAt?: string
  /** Main article text (falls back to the whole page when Readability finds no article). */
  text: string
  /** Whole-page text: quote and figure checks run against this (tables, spec boxes). */
  fullText: string
  /** External links inside the article body (references to follow). */
  links: Array<{ url: string; text: string }>
}

const MAX_HTML = 3_000_000
const MAX_TEXT = 40_000

/** Sites never worth reading as a source (social, video, stores, Q&A, our own site). */
export const SKIP_HOSTS =
  /(^|\.)(twitter\.com|x\.com|facebook\.com|linkedin\.com|instagram\.com|youtube\.com|youtu\.be|reddit\.com|quora\.com|pinterest\.com|tiktok\.com|t\.co|bit\.ly|whatsapp\.com|amazon\.[a-z.]+|flipkart\.com|apps\.apple\.com|play\.google\.com|scribd\.com|slideshare\.net|coursehero\.com|chatgpt\.com|bing\.com|google\.com|news\.google\.com|techsahi\.com|feedburner\.com|doubleclick\.net)$/i

const GOVERNMENT = /(^|\.)(gov|mil|gov\.in|nic\.in|gov\.uk|gc\.ca|gov\.au|europa\.eu|go\.jp|rbi\.org\.in|uidai\.gov\.in|npci\.org\.in)$/i
const RESEARCH =
  /(^|\.)(arxiv\.org|doi\.org|acm\.org|ieee\.org|nature\.com|science\.org|openreview\.net|aclanthology\.org|usenix\.org|neurips\.cc|mlr\.press|biorxiv\.org|ssrn\.com|edu|ac\.uk|ac\.in|iisc\.ac\.in)$/i
const STANDARDS = /(^|\.)(ietf\.org|rfc-editor\.org|w3\.org|whatwg\.org|iso\.org|ecma-international\.org|unicode\.org|nist\.gov|owasp\.org|cve\.org|nvd\.nist\.gov|first\.org)$/i
const REFERENCE = /(^|\.)(wikipedia\.org|developer\.mozilla\.org|caniuse\.com)$/i
/** Established publications with editorial standards (context and independent coverage). */
const NEWS =
  /(^|\.)(arstechnica\.com|theverge\.com|techcrunch\.com|reuters\.com|apnews\.com|bbc\.co\.uk|bbc\.com|theregister\.com|zdnet\.com|wired\.com|engadget\.com|9to5google\.com|9to5mac\.com|macrumors\.com|androidauthority\.com|androidpolice\.com|gsmarena\.com|thehindu\.com|livemint\.com|economictimes\.indiatimes\.com|indianexpress\.com|hindustantimes\.com|ndtv\.com|moneycontrol\.com|business-standard\.com|cnbc\.com|bloomberg\.com|ft\.com|wsj\.com|nytimes\.com|theguardian\.com|washingtonpost\.com|infoq\.com|lwn\.net|phoronix\.com|bleepingcomputer\.com|securityweek\.com|thehackernews\.com|krebsonsecurity\.com|tomshardware\.com|anandtech\.com|pcworld\.com|computerworld\.com|techradar\.com|cnet\.com|axios\.com|semafor\.com|theinformation\.com|venturebeat\.com|siliconangle\.com|datacenterdynamics\.com|medianama\.com|inc42\.com|entrackr\.com|the-ken\.com|techpolicy\.press|404media\.co|platformer\.news|devclass\.com|thenewstack\.io|darkreading\.com|helpnetsecurity\.com)$/i

export const host = (u: string): string => {
  try {
    return new URL(u).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return u
  }
}

/**
 * Classify a source. "official" = the company or project the topic is about (its blog, docs,
 * newsroom or GitHub org), recognised from the hosts research started from or a brand word
 * in the topic.
 */
export function classifySource(
  url: string,
  ctx: { topic?: string; officialHosts?: string[] } = {},
): SourceKind {
  const h = host(url)
  if (GOVERNMENT.test(h)) return 'government'
  if (STANDARDS.test(h)) return 'standards'
  if (RESEARCH.test(h)) return 'research'
  if (REFERENCE.test(h)) return 'reference'
  if ((ctx.officialHosts ?? []).some((o) => sameCompany(o, h))) return 'official'
  if (ctx.topic) {
    const words = new Set(ctx.topic.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])
    const path = (() => {
      try {
        return new URL(url).pathname.toLowerCase()
      } catch {
        return ''
      }
    })()
    // github.com/<org>/… where the org is named in the topic (e.g. github.com/nodejs for "Node.js").
    const org = h === 'github.com' ? path.split('/')[1]?.replace(/[^a-z0-9]/g, '') : ''
    if (org && [...words].some((w) => org.includes(w))) return 'official'
    const labels = h.split('.').slice(0, -1).filter((l) => l.length >= 3)
    if (!NEWS.test(h) && labels.some((l) => words.has(l))) return 'official'
  }
  if (NEWS.test(h)) return 'news'
  return 'other'
}

/** A date a page states, if plausible (not before the web, not in the future). */
function isoDate(v: unknown, now = Date.now()): string | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined
  const d = new Date(v.trim())
  const t = d.getTime()
  if (Number.isNaN(t) || t < Date.UTC(1995, 0, 1) || t > now + 864e5) return undefined
  return d.toISOString()
}

const nameOf = (v: unknown): string | undefined => {
  if (typeof v === 'string') return v.trim() || undefined
  if (Array.isArray(v)) {
    const names = v.map(nameOf).filter(Boolean)
    return names.length ? names.slice(0, 4).join(', ') : undefined
  }
  if (v && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string') {
    return ((v as { name: string }).name).trim() || undefined
  }
  return undefined
}

/** Objects in a page's JSON-LD blocks (flattening @graph and arrays). */
function jsonLdObjects(doc: Document): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      out.push(o)
      if (o['@graph']) walk(o['@graph'])
    }
  }
  for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      walk(JSON.parse(s.textContent ?? ''))
    } catch {
      // Broken JSON-LD is common; ignore it.
    }
  }
  return out
}

/** Publication metadata from JSON-LD, meta tags and <time>, in that order of trust. */
export function pageMetadata(doc: Document): Pick<WebPage, 'title' | 'siteName' | 'author' | 'publishedAt' | 'modifiedAt'> {
  const meta = (...names: string[]) => {
    for (const n of names) {
      const el = doc.querySelector(`meta[property="${n}"], meta[name="${n}"], meta[itemprop="${n}"]`)
      const c = el?.getAttribute('content')?.trim()
      if (c) return c
    }
    return undefined
  }
  const ld = jsonLdObjects(doc).find((o) => o.datePublished || o.dateModified || o.author || o.headline) ?? {}
  const timeEl = doc.querySelector('article time[datetime], time[datetime]')?.getAttribute('datetime') ?? undefined
  const publishedAt =
    isoDate(ld.datePublished) ??
    isoDate(meta('article:published_time', 'citation_publication_date', 'citation_date', 'parsely-pub-date', 'date', 'DC.date.issued', 'dc.date', 'datePublished')) ??
    isoDate(timeEl)
  const modifiedAt = isoDate(ld.dateModified) ?? isoDate(meta('article:modified_time', 'og:updated_time', 'dateModified'))
  const author = nameOf(ld.author) ?? meta('author', 'citation_author', 'parsely-author', 'article:author')
  const siteName = nameOf(ld.publisher) ?? meta('og:site_name', 'application-name')
  const title = (typeof ld.headline === 'string' ? ld.headline : undefined) ?? meta('og:title', 'citation_title') ?? doc.title ?? ''
  return {
    title: title.trim().slice(0, 300),
    ...(siteName ? { siteName: siteName.slice(0, 120) } : {}),
    ...(author && !/^https?:/.test(author) ? { author: author.slice(0, 200) } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(modifiedAt ? { modifiedAt } : {}),
  }
}

/** jsdom and Readability are loaded on first use (only the worker parses pages). */
function dom(): { JSDOM: typeof JSDOMType; VirtualConsole: typeof import('jsdom').VirtualConsole; Readability: typeof import('@mozilla/readability').Readability } {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { JSDOM, VirtualConsole } = require('jsdom') as typeof import('jsdom')
  const { Readability } = require('@mozilla/readability') as typeof import('@mozilla/readability')
  /* eslint-enable @typescript-eslint/no-require-imports */
  return { JSDOM, VirtualConsole, Readability }
}

/** Parse fetched HTML into a WebPage (pure; used by readPage and tests). */
export function parseHtml(html: string, url: string, finalUrl = url): Omit<WebPage, 'status'> {
  const { JSDOM, VirtualConsole, Readability } = dom()
  const virtualConsole = new VirtualConsole() // silence CSS/parse noise
  const page = new JSDOM(html.slice(0, MAX_HTML), { url: finalUrl, virtualConsole })
  const doc = page.window.document
  const metadata = pageMetadata(doc)
  const fullText = htmlToText(html).trim().slice(0, MAX_TEXT)
  let text = ''
  let links: WebPage['links'] = []
  try {
    const article = new Readability(doc.cloneNode(true) as Document, { charThreshold: 300 }).parse()
    text = (article?.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (article?.content) {
      const body = new JSDOM(article.content, { url: finalUrl, virtualConsole }).window.document
      const own = host(finalUrl)
      const seen = new Set<string>()
      for (const a of body.querySelectorAll('a[href]')) {
        const href = (a as HTMLAnchorElement).href
        if (!/^https?:\/\//.test(href)) continue
        const h = host(href)
        const clean = href.replace(/#.*$/, '')
        if (h === own || SKIP_HOSTS.test(h) || seen.has(clean)) continue
        seen.add(clean)
        links.push({ url: clean, text: (a.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) })
        if (links.length >= 40) break
      }
    }
    if (!metadata.author && article?.byline) metadata.author = article.byline.slice(0, 200)
    if (!metadata.publishedAt) {
      const p = isoDate(article?.publishedTime ?? undefined)
      if (p) metadata.publishedAt = p
    }
  } catch {
    links = []
  }
  page.window.close()
  return {
    url,
    finalUrl,
    ...metadata,
    text: (text.length >= 400 ? text : fullText).slice(0, MAX_TEXT),
    fullText,
    links,
  }
}

/** arXiv PDFs → their abstract page (we don't parse PDFs). */
const readableUrl = (url: string) => url.replace(/^https?:\/\/arxiv\.org\/pdf\/([^?#]+?)(?:\.pdf)?$/i, 'https://arxiv.org/abs/$1')

/** Fetch and read one page as a regular browser would. Never throws. */
export async function readPage(url: string, fetchImpl: typeof fetch = fetch): Promise<WebPage> {
  const empty = (status: PageText['status']): WebPage => ({ status, url, finalUrl: url, title: '', text: '', fullText: '', links: [] })
  try {
    const res = await fetchImpl(readableUrl(url), {
      redirect: 'follow',
      headers: { 'user-agent': BROWSER_UA, accept: 'text/html,application/xhtml+xml,text/plain', 'accept-language': 'en-IN,en;q=0.9' },
      signal: AbortSignal.timeout(20_000),
    })
    if (res.status === 404 || res.status === 410) return empty('dead')
    if (!res.ok) return empty('blocked')
    const type = res.headers.get('content-type') ?? ''
    if (!/html|text\/plain|xml/.test(type)) return empty('unreadable')
    const page = parseHtml(await res.text(), url, res.url || url)
    // Bot walls and JavaScript-only shells come back with almost no text.
    return { status: page.fullText.length < 400 ? 'unreadable' : 'ok', ...page }
  } catch {
    return empty('unreadable')
  }
}
