import { env } from '../../config/env'
import { logger } from '../../config/logger'

/**
 * Links in generated articles. The model never writes store URLs (made-up
 * product URLs are usually broken): it marks products as [[buy:Name]] and we
 * turn those into store *search* links, which always resolve. Any other link
 * the model writes is checked, and dead ones are unlinked before saving.
 */

/** IN_FIRST: India stores first, plus Amazon US (default for product mentions). */
export type Market = 'US_UK' | 'IN' | 'IN_FIRST'

export interface AffiliateTags {
  amazonUs: string
  amazonUk: string
  amazonIn: string
  flipkart: string
}

export function affiliateTagsFromEnv(): AffiliateTags {
  return {
    amazonUs: env.AMAZON_TAG_US,
    amazonUk: env.AMAZON_TAG_UK,
    amazonIn: env.AMAZON_TAG_IN,
    flipkart: env.FLIPKART_AFFILIATE_ID,
  }
}

const INDIA_SIGNALS = /\bindia\b|\bindian\b|₹|\brs\.?\s?\d|\blakh\b|\bcrore\b|flipkart/i

// Not the bare word "us" — it's also the pronoun ("what AI can do for us").
const US_UK_SIGNALS = /\b(usa|u\.s\.|united states|america|uk|u\.k\.|united kingdom|britain)\b|[$£]/i

/**
 * Which stores to link: India-only when the topic is about India, US/UK when
 * it names those markets, otherwise India first plus Amazon US (product
 * guides prioritise Indian readers).
 */
export function detectMarket(...texts: Array<string | undefined>): Market {
  if (texts.some((t) => t && INDIA_SIGNALS.test(t))) return 'IN'
  if (texts.some((t) => t && US_UK_SIGNALS.test(t))) return 'US_UK'
  return 'IN_FIRST'
}

/** Store host → which affiliate ID it takes and the URL parameter name. */
const STORE_TAGS: Array<{ host: RegExp; param: 'tag' | 'affid'; tag: (t: AffiliateTags) => string }> = [
  { host: /^www\.amazon\.com$/, param: 'tag', tag: (t) => t.amazonUs },
  { host: /^www\.amazon\.co\.uk$/, param: 'tag', tag: (t) => t.amazonUk },
  { host: /^www\.amazon\.in$/, param: 'tag', tag: (t) => t.amazonIn },
  { host: /^www\.flipkart\.com$/, param: 'affid', tag: (t) => t.flipkart },
]

function storeLinks(name: string, market: Market, tags: AffiliateTags): string {
  const q = encodeURIComponent(name)
  const amazon = (host: string, tag: string) =>
    `https://www.${host}/s?k=${q}${tag ? `&tag=${encodeURIComponent(tag)}` : ''}`
  const flipkart = `https://www.flipkart.com/search?q=${q}${
    tags.flipkart ? `&affid=${encodeURIComponent(tags.flipkart)}` : ''
  }`
  if (market === 'IN') {
    return `[Amazon.in](${amazon('amazon.in', tags.amazonIn)}) · [Flipkart](${flipkart})`
  }
  if (market === 'IN_FIRST') {
    return `[Amazon.in](${amazon('amazon.in', tags.amazonIn)}) · [Flipkart](${flipkart}) · [Amazon US](${amazon('amazon.com', tags.amazonUs)})`
  }
  // US tag only = Amazon OneLink: one amazon.com link, and Amazon sends UK (and
  // other) visitors to their local store, crediting the linked local account.
  if (tags.amazonUs && !tags.amazonUk) {
    return `[Check price on Amazon](${amazon('amazon.com', tags.amazonUs)})`
  }
  return `[Amazon US](${amazon('amazon.com', tags.amazonUs)}) · [Amazon UK](${amazon('amazon.co.uk', tags.amazonUk)})`
}

const STORE_SEARCH_URL =
  /https:\/\/www\.(?:amazon\.(?:com|co\.uk|in)\/s\?k=|flipkart\.com\/search\?q=)[^)\s]*/g

/**
 * Add affiliate IDs to store search links that don't have one yet (for posts
 * written before the IDs were set), then add the disclosure if it's missing.
 * Links that already carry an ID are left alone.
 */
export function retagMarkdown(markdown: string, tags: AffiliateTags = affiliateTagsFromEnv()): string {
  const retagged = markdown.replace(STORE_SEARCH_URL, (url) => {
    const u = new URL(url)
    const store = STORE_TAGS.find((s) => s.host.test(u.hostname))
    const tag = store?.tag(tags)
    if (!store || !tag || u.searchParams.has(store.param)) return url
    return `${url}&${store.param}=${encodeURIComponent(tag)}`
  })
  if (retagged === markdown || /\*Disclosure:/.test(retagged)) return retagged
  const disclosure = affiliateDisclosure(retagged)
  return disclosure ? `${retagged.trimEnd()}\n\n${disclosure}` : retagged
}

const BUY_TOKEN = /\[\[\s*buy\s*:\s*([^\]\n]{2,120}?)\s*\]\]/gi

/**
 * Small local models sometimes wrap an inline citation in square brackets instead of
 * parentheses — "[[CISA](https://…)]" or "[[CISA](https://…))". Rewrite it to the
 * intended "([CISA](https://…))".
 */
export function normalizeCitations(markdown: string): string {
  return markdown.replace(/\[\[([^[\]\n]+)\]\((https?:\/\/[^\s)]+)\)[\])]/g, '([$1]($2))')
}

/**
 * Replace [[buy:Name]] tokens with store search links (first mention of each
 * product only; later mentions become plain text). A token in a heading stays
 * plain in the heading and gets a "Check price" line under it, so headings and
 * their anchors stay clean. Leftover malformed [[...]] collapse to their text.
 */
export function expandBuyLinks(
  markdown: string,
  market: Market,
  tags: AffiliateTags = affiliateTagsFromEnv(),
): string {
  const linked = new Set<string>()
  const out = markdown.split('\n').map((line) => {
    const heading = /^\s{0,3}#{1,6}\s/.test(line)
    const pending: string[] = []
    const replaced = line.replace(BUY_TOKEN, (_m, raw: string) => {
      const name = raw.trim()
      const key = name.toLowerCase()
      if (linked.has(key)) return name
      linked.add(key)
      if (heading) {
        pending.push(name)
        return name
      }
      return `${name} (${storeLinks(name, market, tags)})`
    })
    return pending.length
      ? [replaced, '', ...pending.map((n) => `**Check price:** ${storeLinks(n, market, tags)}`)].join('\n')
      : replaced
  })
  // Anything still wrapped in [[...]] is a malformed token: keep only its text. Then drop
  // the brackets of unclosed or half-closed ones ("[[buy:Name]", "[[Name").
  return out
    .join('\n')
    .replace(/\[\[\s*(?:buy\s*:)?\s*([^\]\n]*?)\s*\]\]/gi, '$1')
    .replace(/\[\[\s*(?:buy\s*:)?\s*([^\]\n]*?)\s*\]?(?=[\s.,;:!?)]|$)/gim, '$1')
}

const STORE_HOST = /(^|\.)(amazon\.(com|co\.uk|in)|flipkart\.com)$/i

function isStoreLink(url: string): boolean {
  try {
    return STORE_HOST.test(new URL(url).hostname)
  } catch {
    return false
  }
}

/**
 * Disclosure line for articles whose store links carry an affiliate ID
 * (required by Amazon Associates and FTC/ASA rules). Empty when none do.
 */
export function affiliateDisclosure(markdown: string): string {
  const amazonTagged = /https:\/\/www\.amazon\.[a-z.]+\/s\?k=[^)\s]*&tag=/.test(markdown)
  const flipkartTagged = /https:\/\/www\.flipkart\.com\/search\?q=[^)\s]*&affid=/.test(markdown)
  if (!amazonTagged && !flipkartTagged) return ''
  return `*Disclosure: TechSahi may earn a commission from purchases made through store links on this page, at no extra cost to you.${
    amazonTagged ? ' As an Amazon Associate, TechSahi earns from qualifying purchases.' : ''
  }*`
}

const MD_LINK = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g
const MAX_CHECKS = 15
const CONCURRENCY = 5
const TIMEOUT_MS = 5000
const DEAD = new Set([404, 410])

type Fetch = typeof fetch

/** false only when the URL is clearly gone (404/410 or no such host). */
async function isAlive(url: string, fetchImpl: Fetch): Promise<boolean> {
  const attempt = async (method: 'HEAD' | 'GET') => {
    const res = await fetchImpl(url, {
      method,
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; TechSahiLinkCheck/1.0)' },
    })
    return res.status
  }
  try {
    const status = await attempt('HEAD')
    if (!DEAD.has(status)) return true
  } catch {
    // Some servers reject HEAD outright; fall through to GET.
  }
  try {
    return !DEAD.has(await attempt('GET'))
  } catch {
    return false
  }
}

/**
 * Check the article's non-store links and unlink dead ones (the text stays).
 * Bot-blocking responses (403/429…) count as alive. Never throws.
 */
export async function verifyLinks(markdown: string, fetchImpl: Fetch = fetch): Promise<string> {
  const urls = [...new Set([...markdown.matchAll(MD_LINK)].map((m) => m[2]!))]
    .filter((u) => !isStoreLink(u))
    .slice(0, MAX_CHECKS)
  if (!urls.length) return markdown

  const dead = new Set<string>()
  for (let i = 0; i < urls.length; i += CONCURRENCY) {
    const batch = urls.slice(i, i + CONCURRENCY)
    const results = await Promise.all(batch.map((u) => isAlive(u, fetchImpl).catch(() => true)))
    batch.forEach((u, j) => {
      if (!results[j]) dead.add(u)
    })
  }
  if (dead.size) logger.info('unlinked dead links in generated article', { urls: [...dead] })
  return markdown.replace(MD_LINK, (m, text: string, url: string) => (dead.has(url) ? text : m))
}

const INTERNAL_LINK = /\[([^\]\n]+)\]\(\/blog\/([a-z0-9-]+)\/?\)/gi

/**
 * Keep internal links only to posts that exist: a relative /blog/<slug> link whose slug
 * isn't in `slugs` becomes plain text, and each post is linked at most once.
 */
export function keepKnownInternalLinks(markdown: string, slugs: Iterable<string>): string {
  const known = new Set(slugs)
  const used = new Set<string>()
  return markdown.replace(INTERNAL_LINK, (_m, text: string, slug: string) => {
    if (!known.has(slug) || used.has(slug)) return text
    used.add(slug)
    return `[${text}](/blog/${slug})`
  })
}
