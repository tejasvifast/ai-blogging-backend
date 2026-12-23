import Anthropic from '@anthropic-ai/sdk'
import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { extractJson } from '../../utils/json'
import { estimateCost } from './cost'
import { dateContext } from './prompts/system'
import type { SourceKind } from './webpage'

/**
 * Research step that runs before any writing (docs/content-rules.md §1,
 * TECHSAHI_QUALITY_STANDARDS.md §2). A strong reader model (RESEARCH_AI_MODEL)
 * searches the web, *reads* the key source pages (web fetch), and returns a research
 * brief plus a fact sheet whose every fact carries the URL it came from and a short
 * verbatim quote. Facts whose URL wasn't searched or fetched are dropped, and a quote is
 * only marked verified when it really appears in the fetched page text — a
 * deterministic check, never the model's own confidence.
 */

export type ArticleType = 'news' | 'explainer' | 'tutorial' | 'comparison'
export type FactKind = 'spec' | 'price' | 'benchmark' | 'statistic' | 'date' | 'event' | 'general'

export interface ResearchSource {
  title: string
  url: string
  publisher?: string
  publishedAt?: string
  /** Set by web research (ai/research.web.ts): government, research, official, news… */
  kind?: SourceKind
  author?: string
  modifiedAt?: string
}

/** Who ran a benchmark and how (required before a benchmark figure may be used). */
export interface BenchmarkContext {
  who: string
  independence: 'independent' | 'vendor' | 'academic'
  environment?: string
  versions?: string
  workload?: string
  method?: string
}

export interface ResearchFact {
  claim: string
  source: string
  date?: string
  kind?: FactKind
  /** Short verbatim quote from the source page that states the fact. */
  evidence?: string
  /** True when `evidence` was found in the fetched text of `source`. */
  evidenceVerified?: boolean
  benchmark?: BenchmarkContext
}

export interface ResearchBrief {
  objective: string
  audience: string
  searchIntent: string
  /** What this article adds beyond existing coverage. */
  originalValue: string
  /** Claims seen in the research that must NOT be stated (unverified, disputed, hype). */
  mustAvoid: string[]
}

export interface FactSheet {
  articleType: ArticleType
  facts: ResearchFact[]
  sources: ResearchSource[]
  misconceptions: string[]
  uncertainties: string[]
  brief?: ResearchBrief
  /** Where sources disagree (both sides, with sources). */
  disagreements?: string[]
  /** What couldn't be verified; the writer must leave these out. */
  gaps?: string[]
}

export interface ResearchResult {
  sheet: FactSheet | null
  /** Why the sheet is missing (no key, API error, refusal, nothing usable found). */
  unavailableReason?: string
  /** Page texts the research read (url → text), reused by the post-writing fact check. */
  pageTexts: Map<string, string>
  cost: number
  searches: number
  fetches: number
  model: string
  /** Web research only: every step taken (searches, pages read, why pages were skipped). */
  log?: string[]
  /** Web research only: research facts that were dropped as outdated or contradicted. */
  rejectedFacts?: Array<ResearchFact & { status: 'OUTDATED' | 'CONTRADICTED'; note: string }>
}

const WEB_SEARCH_COST_USD = 0.01
// Kept small on purpose: every search/fetch and continuation is billed.
const MAX_SEARCHES = 3
const MAX_FETCHES = 3
const MAX_CONTINUATIONS = 1
const MIN_FACTS = 3
const ARTICLE_TYPES: ArticleType[] = ['news', 'explainer', 'tutorial', 'comparison']
const FACT_KINDS: FactKind[] = [
  'spec',
  'price',
  'benchmark',
  'statistic',
  'date',
  'event',
  'general',
]
/** Research is sufficient only with this many quote-verified facts from this many sites. */
export const MIN_VERIFIED_FACTS = 3
export const MIN_SOURCE_DOMAINS = 2
/**
 * Web research (sources carry a kind) is held to more: 5 quote-verified facts from 3+ pages,
 * at least one of them a primary source (official, government, research or standards).
 */
export const WEB_MIN_FACTS = 5
export const WEB_MIN_SOURCES = 3
const PRIMARY: SourceKind[] = ['government', 'research', 'standards', 'official']

const canonical = (url: string) => url.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()
const str = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.trim().slice(0, max) : ''
/** Lower-case, collapse whitespace and quotes so a quote can be matched against page text. */
const squash = (s: string) =>
  s
    .toLowerCase()
    .replace(/[‘’“”"'`]/g, '')
    .replace(/[^\p{L}\p{N}%.$₹£€]+/gu, ' ')
    .trim()

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

function normaliseBenchmark(v: unknown): BenchmarkContext | undefined {
  if (!v || typeof v !== 'object') return undefined
  const b = v as Record<string, unknown>
  const who = str(b.who, 200)
  const independence = str(b.independence, 20) as BenchmarkContext['independence']
  if (!who || !['independent', 'vendor', 'academic'].includes(independence)) return undefined
  const opt = (k: string) => (str(b[k], 300) ? { [k]: str(b[k], 300) } : {})
  return {
    who,
    independence,
    ...opt('environment'),
    ...opt('versions'),
    ...opt('workload'),
    ...opt('method'),
  }
}

/**
 * Validate the model's research JSON. Keeps only facts whose source is one of
 * `allowedUrls` (pages the web search returned or the model fetched, or seed sources),
 * verifies quotes against `pageTexts`, and moves benchmark facts without a known
 * tester to `gaps`.
 */
export function normaliseFactSheet(
  json: unknown,
  allowedUrls: ResearchSource[],
  pageTexts: Map<string, string> = new Map(),
): FactSheet | null {
  if (!json || typeof json !== 'object') return null
  const raw = json as Record<string, unknown>
  const allowed = new Map(allowedUrls.map((s) => [canonical(s.url), s]))
  const texts = new Map([...pageTexts].map(([u, t]) => [canonical(u), squash(t)]))
  const list = (v: unknown, max = 10) =>
    (Array.isArray(v) ? v : [])
      .map((x) => str(x, 300))
      .filter(Boolean)
      .slice(0, max)
  const gaps = list(raw.gaps, 15)

  const facts: ResearchFact[] = []
  for (const f of Array.isArray(raw.facts) ? raw.facts : []) {
    if (!f || typeof f !== 'object') continue
    const r = f as Record<string, unknown>
    const claim = str(r.claim, 500)
    const source = str(r.source, 500)
    if (claim.length < 10 || !allowed.has(canonical(source))) continue
    const kind = FACT_KINDS.includes(str(r.kind, 20) as FactKind)
      ? (str(r.kind, 20) as FactKind)
      : 'general'
    const benchmark = normaliseBenchmark(r.benchmark)
    if (kind === 'benchmark' && !benchmark) {
      gaps.push(`Benchmark without a known tester/method (not usable): ${claim}`)
      continue
    }
    const evidence = str(r.evidence, 400)
    const page = texts.get(canonical(source))
    const quote = squash(evidence)
    const date = str(r.date, 40)
    facts.push({
      claim,
      source: allowed.get(canonical(source))!.url,
      kind,
      ...(date ? { date } : {}),
      ...(evidence ? { evidence } : {}),
      evidenceVerified: Boolean(page && quote.length >= 12 && page.includes(quote)),
      ...(benchmark ? { benchmark } : {}),
    })
  }
  if (facts.length < MIN_FACTS) return null

  const used = new Set(facts.map((f) => canonical(f.source)))
  const meta = new Map<string, { publisher?: string; publishedAt?: string }>()
  for (const s of Array.isArray(raw.sources) ? raw.sources : []) {
    if (!s || typeof s !== 'object') continue
    const r = s as Record<string, unknown>
    const publisher = str(r.publisher, 120)
    const publishedAt = str(r.publishedAt, 40)
    meta.set(canonical(str(r.url, 500)), {
      ...(publisher ? { publisher } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    })
  }
  const sources = [...allowed.values()]
    .filter((s) => used.has(canonical(s.url)))
    .map((s) => ({ ...s, ...meta.get(canonical(s.url)) }))
  const type = str(raw.articleType, 20) as ArticleType
  const b =
    raw.brief && typeof raw.brief === 'object' ? (raw.brief as Record<string, unknown>) : null
  const brief: ResearchBrief | undefined = b
    ? {
        objective: str(b.objective, 400),
        audience: str(b.audience, 300),
        searchIntent: str(b.searchIntent, 400),
        originalValue: str(b.originalValue, 500),
        mustAvoid: list(b.mustAvoid),
      }
    : undefined

  return {
    articleType: ARTICLE_TYPES.includes(type) ? type : 'explainer',
    facts: facts.slice(0, 40),
    sources,
    misconceptions: list(raw.misconceptions, 8),
    uncertainties: list(raw.uncertainties, 8),
    ...(brief ? { brief } : {}),
    disagreements: list(raw.disagreements, 8),
    gaps: gaps.slice(0, 15),
  }
}

const GENERIC_LABELS = new Set(['www', 'blog', 'blogs', 'news', 'newsroom', 'developers', 'developer', 'docs', 'support', 'cloud', 'com', 'org', 'net', 'co', 'uk', 'in', 'io', 'dev', 'ai', 'app', 'gov'])

/** Same publisher if the hosts share a non-generic label (e.g. "google", "microsoft"). */
export function sameCompany(a: string, b: string): boolean {
  const brands = (h: string) => new Set(h.toLowerCase().split('.').filter((l) => l && !GENERIC_LABELS.has(l)))
  const ba = brands(a)
  return [...brands(b)].some((l) => ba.has(l))
}

/**
 * Is the research good enough to write from? Every fact already has a source URL that the
 * search or fetch returned (normaliseFactSheet drops the rest); require enough of them from
 * more than one site. Quote verification is shown as a bonus label ([confirmed]) but isn't
 * required — matching verbatim quotes against page text proved too brittle to gate on.
 */
export function assessResearch(sheet: FactSheet | null): {
  sufficient: boolean
  reasons: string[]
} {
  if (!sheet) return { sufficient: false, reasons: ['no usable research'] }
  // Independent = different publishers: blog.google and developers.google.com are one.
  const publishers: string[] = []
  for (const h of new Set(sheet.facts.map((f) => host(f.source)))) {
    if (!publishers.some((p) => sameCompany(p, h))) publishers.push(h)
  }
  const domains = new Set(publishers)
  const reasons: string[] = []
  if (sheet.facts.length < MIN_VERIFIED_FACTS) {
    reasons.push(`only ${sheet.facts.length} sourced fact(s) (need ${MIN_VERIFIED_FACTS})`)
  }
  if (domains.size < MIN_SOURCE_DOMAINS) {
    reasons.push(`facts come from ${domains.size} site(s) (need ${MIN_SOURCE_DOMAINS} independent sites)`)
  }
  if (!sheet.brief?.searchIntent) reasons.push('research brief incomplete')
  if (sheet.sources.some((s) => s.kind)) {
    const verified = sheet.facts.filter((f) => f.evidenceVerified)
    const citedPages = new Set(verified.map((f) => canonical(f.source)))
    const primary = sheet.sources.filter((s) => s.kind && PRIMARY.includes(s.kind) && citedPages.has(canonical(s.url)))
    if (verified.length < WEB_MIN_FACTS) reasons.push(`only ${verified.length} quote-verified fact(s) (need ${WEB_MIN_FACTS})`)
    if (citedPages.size < WEB_MIN_SOURCES) reasons.push(`facts come from ${citedPages.size} page(s) (need ${WEB_MIN_SOURCES})`)
    if (!primary.length) reasons.push('no primary source (official, government, research or standards page) supports the facts')
  }
  return { sufficient: reasons.length === 0, reasons }
}

/** Research brief + fact sheet as prompt text for the outline/section/FAQ writers. */
export function formatFactSheet(sheet: FactSheet): string {
  const lines: string[] = []
  if (sheet.brief) {
    lines.push(
      'RESEARCH BRIEF',
      `- Objective: ${sheet.brief.objective}`,
      `- Audience: ${sheet.brief.audience}`,
      `- Search intent: ${sheet.brief.searchIntent}`,
      `- Original value this article must deliver: ${sheet.brief.originalValue}`,
      '',
    )
  }
  lines.push(
    'RESEARCH FACT SHEET (from web research today). For any specific number, date, price, spec, version, product name, event or quote, use ONLY facts listed here and link the source inline right after the claim as a Markdown link, e.g. "… was finalised in August 2024 ([NIST](https://...))". Facts marked [confirmed] were checked against the source page; prefer them. If the sheet doesn\'t support a specific claim, leave it out or speak generally.',
    '',
    'Facts:',
    ...sheet.facts.map((f) => {
      const bench = f.benchmark
        ? ` [benchmark by ${f.benchmark.who}, ${f.benchmark.independence}${f.benchmark.environment ? `, ${f.benchmark.environment}` : ''}${f.benchmark.versions ? `, ${f.benchmark.versions}` : ''}${f.benchmark.method ? `, method: ${f.benchmark.method}` : ''}]${
            f.benchmark.independence === 'vendor'
              ? ` [vendor claim — attribute it in the sentence ("${f.benchmark.who} says…"), never as an independent result]`
              : ''
          }`
        : ''
      return `- ${f.evidenceVerified ? '[confirmed] ' : ''}${f.claim}${bench} — source: ${f.source}${f.date ? ` (${f.date})` : ''}`
    }),
  )
  if (sheet.misconceptions.length) {
    lines.push(
      '',
      'Common misconceptions to correct:',
      ...sheet.misconceptions.map((m) => `- ${m}`),
    )
  }
  if (sheet.disagreements?.length) {
    lines.push(
      '',
      'Sources disagree on (present both sides, never pick the more impressive number):',
      ...sheet.disagreements.map((d) => `- ${d}`),
    )
  }
  const avoid = [...(sheet.brief?.mustAvoid ?? []), ...(sheet.gaps ?? [])]
  if (avoid.length) {
    lines.push(
      '',
      'Do NOT state these (unverified, disputed or unusable):',
      ...avoid.map((g) => `- ${g}`),
    )
  }
  if (sheet.uncertainties.length) {
    lines.push(
      '',
      'Open uncertainties (say so if you touch these):',
      ...sheet.uncertainties.map((u) => `- ${u}`),
    )
  }
  return lines.join('\n')
}

/** Models that accept `effort` and server-side `fallbacks`. */
const MODERN_MODEL = /claude-(sonnet-5|opus-5|fable-5|opus-4-[678]|sonnet-4-6)/

/** Web tool versions the model supports (dynamic-filtering variants need Sonnet/Opus 4.6+). */
function webTools(model: string): Anthropic.Beta.BetaToolUnion[] {
  const basic = /haiku-4|sonnet-4-5|opus-4-5|claude-3/.test(model)
  return basic
    ? [
        { type: 'web_search_20250305', name: 'web_search', max_uses: MAX_SEARCHES },
        { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: MAX_FETCHES },
      ]
    : [
        { type: 'web_search_20260209', name: 'web_search', max_uses: MAX_SEARCHES },
        { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: MAX_FETCHES },
      ]
}

function researchPrompt(topic: string, angle?: string): string {
  return `${dateContext()}

You are the researcher and fact checker for a technology publication. Nobody writes until you finish.
Topic: "${topic}"${angle ? `\nAngle: ${angle}` : ''}

1. Understand the topic: what it is, why it matters now, who the reader is, and what they want to learn.
2. Search for current, authoritative information. Source priority: (1) official documentation, company announcements, government/regulators, standards bodies, original research papers; (2) established tech publications, independent benchmarks, security research organisations; (3) developer blogs and community posts — context only, never the sole evidence for an important claim.
3. FETCH and READ the 2–3 most important source pages with web_fetch before recording facts from them. Do not record a fact you only saw in a search snippet unless you could not fetch the page (then leave "evidence" empty).
4. Cross-check important numbers (statistics, prices, specs, benchmarks, dates) against a second independent source where possible. Several sites repeating one press release are ONE source. If sources disagree, record both under "disagreements" — never silently pick the more impressive number.
5. Benchmarks: record a benchmark only with who ran it, whether independent / vendor / academic, and the environment (hardware), software versions, workload and method when stated. Otherwise put it under "gaps".
6. Product or buying-guide topics: also research India — official availability, Indian configuration, approximate INR price from the manufacturer's India site or an Indian retailer (Amazon.in, Flipkart, Croma, Reliance Digital, Vijay Sales), with the date; and the US price for comparison.
7. List what you could not verify under "gaps". Never fill a gap with an assumption.

Reply with ONLY this JSON:
{
  "articleType": "news" | "explainer" | "tutorial" | "comparison",
  "brief": {
    "objective": "what the article must achieve",
    "audience": "who reads it",
    "searchIntent": "what a reader searching this topic wants answered",
    "originalValue": "what this article will add beyond a generic summary (example, checklist, comparison, India details…)",
    "mustAvoid": ["claims seen in the research that must not be stated: unverified, hype, disputed"]
  },
  "sources": [{ "url": "exact URL", "publisher": "who published it", "publishedAt": "publication date if shown" }],
  "facts": [{
    "claim": "one specific, verifiable fact",
    "source": "exact URL of a page you found that states it",
    "evidence": "a short verbatim quote (8–30 words) copied from that page that states the fact",
    "kind": "spec" | "price" | "benchmark" | "statistic" | "date" | "event" | "general",
    "date": "publication date if known",
    "benchmark": { "who": "…", "independence": "independent" | "vendor" | "academic", "environment": "…", "versions": "…", "workload": "…", "method": "…" }
  }],
  "disagreements": ["where sources differ, with both sources"],
  "misconceptions": ["common misconceptions about this topic"],
  "uncertainties": ["things that are unclear, rumoured or changing"],
  "gaps": ["important things you could not verify"]
}
Rules: 8–25 facts. Omit "benchmark" unless kind is "benchmark". Every "source" must be a URL you searched or fetched. Never invent facts, numbers, quotes or URLs.`
}

let client: Anthropic | null = null

/**
 * Research a topic with web search + web fetch. Never throws: on any problem it
 * returns `sheet: null` with a reason, and the caller does not write the article.
 */
export async function researchTopic(args: {
  topic: string
  angle?: string
  seedSources?: ResearchSource[]
}): Promise<ResearchResult> {
  const model = env.RESEARCH_AI_MODEL
  const empty = { pageTexts: new Map<string, string>(), cost: 0, searches: 0, fetches: 0, model }
  if (!env.ANTHROPIC_API_KEY)
    return { sheet: null, unavailableReason: 'ANTHROPIC_API_KEY not set', ...empty }
  client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY })

  const messages: Anthropic.Beta.BetaMessageParam[] = [
    { role: 'user', content: researchPrompt(args.topic, args.angle) },
  ]
  const found: ResearchSource[] = [...(args.seedSources ?? [])]
  const pageTexts = new Map<string, string>()
  let text = ''
  let inputTokens = 0
  let outputTokens = 0
  let searches = 0
  let fetches = 0

  try {
    for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
      const res = await client.beta.messages.create({
        model,
        max_tokens: 8000,
        messages,
        tools: webTools(model),
        // Effort and server-side fallbacks exist only on current-generation models.
        ...(MODERN_MODEL.test(model)
          ? {
              output_config: { effort: env.RESEARCH_EFFORT },
              betas: ['server-side-fallback-2026-07-01'],
              fallbacks: 'default' as const,
            }
          : {}),
      })
      inputTokens += res.usage.input_tokens
      outputTokens += res.usage.output_tokens
      searches += res.usage.server_tool_use?.web_search_requests ?? 0
      fetches += res.usage.server_tool_use?.web_fetch_requests ?? 0
      if (res.stop_reason === 'refusal') {
        return {
          sheet: null,
          unavailableReason: 'research request was declined (refusal)',
          ...empty,
          model,
        }
      }
      for (const block of res.content) {
        if (block.type === 'text') text += block.text
        if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
          for (const r of block.content) found.push({ title: r.title, url: r.url })
        }
        if (block.type === 'web_fetch_tool_result' && block.content.type === 'web_fetch_result') {
          const doc = block.content.content
          found.push({ title: doc.title ?? block.content.url, url: block.content.url })
          if (doc.source.type === 'text') pageTexts.set(block.content.url, doc.source.data)
        }
      }
      if (res.stop_reason !== 'pause_turn') break
      messages.push({ role: 'assistant', content: res.content })
    }
  } catch (err) {
    logger.warn('article research failed', { topic: args.topic, error: String(err) })
    return {
      sheet: null,
      unavailableReason: `research failed: ${String(err)}`,
      ...empty,
      searches,
      fetches,
    }
  }

  const cost =
    (estimateCost(model, {
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      totalTokens: inputTokens + outputTokens,
    }) ?? 0) +
    searches * WEB_SEARCH_COST_USD

  let sheet: FactSheet | null = null
  try {
    sheet = normaliseFactSheet(extractJson<unknown>(text), found, pageTexts)
  } catch (err) {
    logger.warn('research fact sheet unparseable', { topic: args.topic, error: String(err) })
  }
  logger.info('research done', { topic: args.topic, model, searches, fetches, pagesWithText: pageTexts.size, cost })
  const base = { pageTexts, cost, searches, fetches, model }
  return sheet
    ? { sheet, ...base }
    : { sheet: null, unavailableReason: 'research found too few verifiable facts', ...base }
}
