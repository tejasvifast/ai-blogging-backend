/**
 * Claim-level source verification (TECHSAHI_QUALITY_STANDARDS.md §2, docs/content-rules.md).
 *
 * Every sentence, list item or table row that states a figure is a claim. Each claim's
 * figures are looked up in the text of the pages it cites — deterministically, with no
 * model judgement: an HTTP 200 alone never counts as support, and neither does a model's
 * confidence. Verdicts:
 *   verified      every figure in the claim appears on a cited page
 *   not_found     a cited page was read, but a figure isn't on it (wrong, rounded, or
 *                 rendered by JavaScript — a human must check; never auto-published)
 *   unverifiable  no cited page could be read (bot-blocked, PDF, timeout)
 *   unsourced     the claim has no source link in its block
 *   dead_link     a cited page returns 404/410
 */

export type ClaimVerdict = 'verified' | 'not_found' | 'unverifiable' | 'unsourced' | 'dead_link'

export interface Claim {
  /** The sentence / list item / table row, trimmed for display. */
  text: string
  /** Normalised numbers the claim states (e.g. "79990", "19", "1.5", "24.12.0"). */
  figures: string[]
  /** External URLs linked in the same block (paragraph, list item or table). */
  urls: string[]
  /** A performance comparison ("2x faster", "30% less latency", "req/s"…). */
  benchmark: boolean
}

export interface VerifiedClaim extends Claim {
  verdict: ClaimVerdict
  /** Figures that weren't found on any readable cited page. */
  missing: string[]
  /** The cited page that supported (or was checked for) the claim. */
  checkedUrl?: string
}

export interface PageText {
  status: 'ok' | 'blocked' | 'dead' | 'unreadable'
  text: string
}

export type FetchPage = (url: string) => Promise<PageText>

const STORE_HOST = /(^|\.)(amazon\.(com|co\.uk|in)|flipkart\.com)$/i
const MD_LINK = /\[[^\]\n]*\]\((https?:\/\/[^\s)]+)\)/g

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)'
const DATE_TOKEN = new RegExp(`\\b${MONTH}\\.?\\s+(?:\\d{1,2},?\\s+)?(?:19|20)\\d{2}\\b`, 'gi')
/** Counts with 2+ digits before a plural noun ("63 languages", "3,000 cells", "70 tips"). */
const COUNT_TOKEN = /(?:\b\d{1,3}(?:,\d{3})+|\b\d{2,})\s+(?!(?:years|days|weeks|months)\b)[a-z][a-z-]*s\b/gi

/** A figure worth checking: %, currency, multiplier, or a number with a unit/scale. */
const FIGURE_TOKEN =
  /(?:[$£₹€]\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:lakh|crore|million|billion|bn|m|k))?)|(?:\d[\d,]*(?:\.\d+)?\s?(?:%|percent|per cent|x\b|×|lakh|crore|million|billion|trillion|GB|TB|MB|GHz|MHz|Hz|MP|mAh|Wh|W\b|nm|ms\b|fps|req\/s|tokens\/s|TOPS|TFLOPS|inch|"|mm|kg|g\b|hours?|hrs?))|(?:\bv?\d+\.\d+\.\d+\b)/gi

/** Performance comparisons that need benchmark context (who, how, on what). */
export const BENCHMARK_PHRASE =
  /\b\d+(?:\.\d+)?\s?[x×]\s+(?:faster|slower|quicker|more efficient|smaller|larger|higher|lower|throughput)\b|\b\d+(?:\.\d+)?\s?%\s+(?:faster|slower|less|lower|higher|more|smaller|fewer|improvement|reduction|better|quicker)\b|\b(?:req\/s|requests per second|ops\/s(?:ec)?|tokens\/s(?:ec)?|tokens per second)\b|\b\d+(?:\.\d+)?\s?ms\b/i

/**
 * Who/how wording that turns a number into an attributed measurement — including a vendor
 * stating its own figure ("Google says…", "Samsung announced…").
 */
const ATTRIBUTION =
  /\b(?:benchmark(?:s|ed)?|measured|test(?:s|ed|ing)?|according to|reports?|reported|claims?|vendor|independent|study|paper|survey|found that|says|said|announced|states|stated|estimates?|on (?:an? )?\S+ (?:machine|laptop|server|instance|VM)|hardware)\b/i

const withoutCode = (md: string) => md.replace(/```[\s\S]*?```/g, '')

/** "₹2,99,900" → "299900", "19 percent" → "19", "1.5x" → "1.5", "v24.12.0" → "24.12.0". */
export function normaliseFigure(token: string): string | null {
  // A date ("December 9, 2026", "August 2024") is checked by its year.
  if (new RegExp(`^${MONTH}`, 'i').test(token.trim())) return token.match(/(?:19|20)\d{2}/)?.[0] ?? null
  const version = token.match(/\d+\.\d+\.\d+/)
  if (version) return version[0]
  const num = token.match(/\d[\d,]*(?:\.\d+)?/)
  if (!num) return null
  const value = num[0].replace(/,/g, '')
  // Bare single digits ("3 hours", "2x") are too common to verify meaningfully.
  if (/^\d$/.test(value) && !/[%$£₹€]/.test(token)) return null
  return value
}

/** Numbers that appear in a page's text, normalised the same way as claim figures. */
export function pageNumbers(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.matchAll(/\d+\.\d+\.\d+|\d[\d,]*(?:\.\d+)?/g)) {
    const raw = m[0]
    out.add(raw.replace(/,/g, ''))
    // "2.30" on a page matches "2.3" in a claim.
    if (/\.\d*0$/.test(raw)) out.add(raw.replace(/,/g, '').replace(/0+$/, '').replace(/\.$/, ''))
  }
  return out
}

function blockUrls(block: string): string[] {
  const urls = new Set<string>()
  for (const m of block.matchAll(MD_LINK)) {
    try {
      const u = new URL(m[1]!)
      if (!STORE_HOST.test(u.hostname) && !/techsahi\.com$/i.test(u.hostname)) urls.add(u.href)
    } catch {
      /* not a URL */
    }
  }
  return [...urls]
}

/** Text without Markdown link targets, so figures inside URLs aren't treated as claims. */
const visibleText = (s: string) => s.replace(/\]\([^)]*\)/g, ']').replace(/https?:\/\/\S+/g, '')

/**
 * Claims in an article: each paragraph, list item and table row that states a figure.
 * Headings, code, the Sources list and store-link lines are skipped.
 */
export function extractClaims(markdown: string): Claim[] {
  const body = withoutCode(markdown).split(/^##\s+(?:Sources|References)\b/im)[0] ?? ''
  const claims: Claim[] = []
  for (const block of body.split(/\n{2,}/)) {
    const trimmed = block.trim()
    if (!trimmed || /^#/.test(trimmed)) continue
    const isTable = /^\|/.test(trimmed)
    // A table's sources may sit in a column or in the block; list items stand alone.
    const units = isTable
      ? trimmed.split('\n').filter((l) => /^\|/.test(l) && !/^\|[\s|:-]+\|$/.test(l))
      : /^\s*([-*+]|\d+\.)\s/m.test(trimmed)
        ? trimmed.split(/\n(?=\s*(?:[-*+]|\d+\.)\s)/)
        : [trimmed]
    const blockLinks = blockUrls(trimmed)
    for (const unit of units) {
      const visible = visibleText(unit)
      const figures = [
        ...new Set(
          [...visible.matchAll(FIGURE_TOKEN), ...visible.matchAll(COUNT_TOKEN), ...visible.matchAll(DATE_TOKEN)]
            .map((m) => normaliseFigure(m[0]))
            .filter((f): f is string => Boolean(f)),
        ),
      ]
      if (!figures.length) continue
      const own = blockUrls(unit)
      claims.push({
        text: visible.replace(/\s+/g, ' ').trim().slice(0, 220),
        figures,
        // A table row inherits the table's links (e.g. a source line under the table).
        urls: own.length ? own : isTable ? blockLinks : [],
        benchmark: BENCHMARK_PHRASE.test(visible),
      })
    }
  }
  return claims
}

/** Paragraphs with a performance comparison but no link or no attribution (who measured it). */
export function checkBenchmarks(markdown: string): string[] {
  return withoutCode(markdown)
    .split(/\n{2,}/)
    .filter((p) => !/^\s*#/.test(p) && BENCHMARK_PHRASE.test(visibleText(p)))
    .filter((p) => !/\]\(https?:\/\//.test(p) || !ATTRIBUTION.test(visibleText(p)))
    .map((p) => visibleText(p).replace(/\s+/g, ' ').trim().slice(0, 160))
}

export const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

/** Readable text of an HTML page (scripts, styles and tags removed). */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;|&#39;|&rsquo;/g, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/\s+/g, ' ')
}

/** Fetch a page's text as a regular browser would. Never throws. */
export async function fetchPageText(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PageText> {
  try {
    const res = await fetchImpl(url, {
      redirect: 'follow',
      headers: { 'user-agent': BROWSER_UA, accept: 'text/html,application/xhtml+xml,text/plain' },
      signal: AbortSignal.timeout(20_000),
    })
    if (res.status === 404 || res.status === 410) return { status: 'dead', text: '' }
    if (!res.ok) return { status: 'blocked', text: '' }
    const type = res.headers.get('content-type') ?? ''
    if (!/html|text\/plain|xml/.test(type)) return { status: 'unreadable', text: '' }
    const text = htmlToText(await res.text())
    // Bot walls and JS-only shells come back with almost no text.
    return text.length < 400 ? { status: 'unreadable', text } : { status: 'ok', text }
  } catch {
    return { status: 'unreadable', text: '' }
  }
}

/** Caches page fetches for one run; `known` holds texts already read (e.g. by research). */
export function pageCache(
  known: Map<string, string> = new Map(),
  fetchImpl?: typeof fetch,
): FetchPage {
  const cache = new Map<string, Promise<PageText>>()
  for (const [url, text] of known) cache.set(url, Promise.resolve({ status: 'ok', text }))
  return (url) => {
    if (!cache.has(url)) cache.set(url, fetchPageText(url, fetchImpl))
    return cache.get(url)!
  }
}

/** Check each claim's figures against the text of the pages it cites. */
export async function verifyClaims(
  claims: Claim[],
  fetchPage: FetchPage,
  concurrency = 6,
): Promise<VerifiedClaim[]> {
  const urls = [...new Set(claims.flatMap((c) => c.urls))]
  const pages = new Map<string, PageText>()
  for (let i = 0; i < urls.length; i += concurrency) {
    const batch = urls.slice(i, i + concurrency)
    const results = await Promise.all(batch.map(fetchPage))
    batch.forEach((u, j) => pages.set(u, results[j]!))
  }
  return claims.map((claim) => {
    if (!claim.urls.length) return { ...claim, verdict: 'unsourced', missing: claim.figures }
    const readable = claim.urls.filter((u) => pages.get(u)?.status === 'ok')
    if (!readable.length) {
      const dead = claim.urls.every((u) => pages.get(u)?.status === 'dead')
      return { ...claim, verdict: dead ? 'dead_link' : 'unverifiable', missing: claim.figures }
    }
    const numbers = readable.map((u) => ({ url: u, nums: pageNumbers(pages.get(u)!.text) }))
    const missing = claim.figures.filter((f) => !numbers.some((p) => p.nums.has(f)))
    const best = numbers.find((p) => claim.figures.some((f) => p.nums.has(f))) ?? numbers[0]!
    return {
      ...claim,
      verdict: missing.length ? 'not_found' : 'verified',
      missing,
      checkedUrl: best.url,
    }
  })
}

export type ClaimSummary = {
  total: number
  verified: number
  notFound: number
  unverifiable: number
  unsourced: number
  deadLinks: number
  unattributedBenchmarks: number
}

export function summariseClaims(
  claims: VerifiedClaim[],
  unattributedBenchmarks: string[],
): ClaimSummary {
  const count = (v: ClaimVerdict) => claims.filter((c) => c.verdict === v).length
  return {
    total: claims.length,
    verified: count('verified'),
    notFound: count('not_found'),
    unverifiable: count('unverifiable'),
    unsourced: count('unsourced'),
    deadLinks: count('dead_link'),
    unattributedBenchmarks: unattributedBenchmarks.length,
  }
}
