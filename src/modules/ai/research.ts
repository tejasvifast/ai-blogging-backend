import Anthropic from '@anthropic-ai/sdk'
import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { extractJson } from '../../utils/json'
import { estimateCost } from './cost'
import { dateContext } from './prompts/system'

/**
 * Research step that runs before any writing (docs/content-rules.md §1): Claude
 * searches the web and returns a fact sheet whose every fact carries the URL it
 * came from. The writing prompts may only state specifics from this sheet, and
 * facts whose URL didn't come from the search results are dropped, so the
 * article can't cite pages nobody looked at.
 */

export type ArticleType = 'news' | 'explainer' | 'tutorial' | 'comparison'

export interface ResearchSource {
  title: string
  url: string
}

export interface ResearchFact {
  claim: string
  source: string
  date?: string
}

export interface FactSheet {
  articleType: ArticleType
  facts: ResearchFact[]
  sources: ResearchSource[]
  misconceptions: string[]
  uncertainties: string[]
}

export interface ResearchResult {
  sheet: FactSheet | null
  /** Why the sheet is missing (no key, API error, nothing usable found). */
  unavailableReason?: string
  cost: number
  searches: number
  model: string
}

const WEB_SEARCH_COST_USD = 0.01
const MAX_SEARCHES = 5
const MAX_CONTINUATIONS = 3
const MIN_FACTS = 3
const ARTICLE_TYPES: ArticleType[] = ['news', 'explainer', 'tutorial', 'comparison']

const canonical = (url: string) => url.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')

/**
 * Validate the model's fact-sheet JSON. Keeps only facts whose source is one of
 * `allowedUrls` (pages the web search actually returned, or seed sources).
 */
export function normaliseFactSheet(json: unknown, allowedUrls: ResearchSource[]): FactSheet | null {
  if (!json || typeof json !== 'object') return null
  const raw = json as Record<string, unknown>
  const allowed = new Map(allowedUrls.map((s) => [canonical(s.url), s]))

  const facts: ResearchFact[] = []
  for (const f of Array.isArray(raw.facts) ? raw.facts : []) {
    if (!f || typeof f !== 'object') continue
    const claim = str((f as Record<string, unknown>).claim, 500)
    const source = str((f as Record<string, unknown>).source, 500)
    const date = str((f as Record<string, unknown>).date, 40)
    if (claim.length < 10 || !allowed.has(canonical(source))) continue
    facts.push({ claim, source: allowed.get(canonical(source))!.url, ...(date ? { date } : {}) })
  }
  if (facts.length < MIN_FACTS) return null

  const used = new Set(facts.map((f) => canonical(f.source)))
  const sources = [...allowed.values()].filter((s) => used.has(canonical(s.url)))
  const list = (v: unknown) =>
    (Array.isArray(v) ? v : []).map((x) => str(x, 300)).filter(Boolean).slice(0, 8)
  const type = str(raw.articleType, 20) as ArticleType

  return {
    articleType: ARTICLE_TYPES.includes(type) ? type : 'explainer',
    facts: facts.slice(0, 40),
    sources,
    misconceptions: list(raw.misconceptions),
    uncertainties: list(raw.uncertainties),
  }
}

/** Fact sheet as prompt text for the outline/section/FAQ writers. */
export function formatFactSheet(sheet: FactSheet): string {
  const lines = [
    'RESEARCH FACT SHEET (from web research today). For any specific number, date, price, spec, version, product name, event or quote, use ONLY facts listed here and link the source inline right after the claim as a Markdown link, e.g. "… was finalised in August 2024 ([NIST](https://...))". If the sheet doesn\'t support a specific claim, leave it out or speak generally.',
    '',
    'Facts:',
    ...sheet.facts.map((f) => `- ${f.claim} — source: ${f.source}${f.date ? ` (${f.date})` : ''}`),
  ]
  if (sheet.misconceptions.length) {
    lines.push('', 'Common misconceptions to correct:', ...sheet.misconceptions.map((m) => `- ${m}`))
  }
  if (sheet.uncertainties.length) {
    lines.push('', 'Open uncertainties (say so if you touch these):', ...sheet.uncertainties.map((u) => `- ${u}`))
  }
  return lines.join('\n')
}

let client: Anthropic | null = null

/**
 * Research a topic with Claude's web search tool. Never throws: on any problem
 * it returns `sheet: null` with a reason, and the caller holds the article as
 * a draft (never auto-publishes unverified writing).
 */
export async function researchTopic(args: {
  topic: string
  angle?: string
  seedSources?: ResearchSource[]
}): Promise<ResearchResult> {
  const model = env.DEFAULT_AI_MODEL
  if (!env.ANTHROPIC_API_KEY) {
    return { sheet: null, unavailableReason: 'ANTHROPIC_API_KEY not set', cost: 0, searches: 0, model }
  }
  client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY })

  const prompt = `${dateContext()}

You are researching an article for a technology publication before anyone writes it.
Topic: "${args.topic}"${args.angle ? `\nAngle: ${args.angle}` : ''}

Use web search to find current, authoritative information. Prefer, in order: official documentation and announcements, government/regulatory and standards bodies, academic research, original technical research, then reputable technology publications. Check publication dates and prefer the newest information. For products, use manufacturer pages for specifications.
For product or buying-guide topics, also research India: whether each product is officially sold in India, its Indian configuration and approximate INR price from the manufacturer's India site or an Indian retailer listing (Amazon.in, Flipkart, Croma, Reliance Digital, Vijay Sales), and the US price for comparison. Record each price as a fact with its source URL and date; if Indian availability can't be confirmed, add that to "uncertainties".

Then reply with ONLY this JSON:
{
  "articleType": "news" | "explainer" | "tutorial" | "comparison",
  "facts": [{ "claim": "one specific, verifiable fact", "source": "exact URL of a page you found that states it", "date": "publication date if known" }],
  "misconceptions": ["common misconceptions about this topic"],
  "uncertainties": ["things that are unclear, disputed, rumoured or changing"]
}
Rules: 8–25 facts. Every fact's "source" must be the URL of a search result that supports it. Never invent facts, numbers or URLs; if you can't verify something, put it under "uncertainties" instead.`

  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: prompt }]
  const found: ResearchSource[] = [...(args.seedSources ?? [])]
  let text = ''
  let inputTokens = 0
  let outputTokens = 0
  let searches = 0

  try {
    for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
      const res = await client.messages.create({
        model,
        max_tokens: 6000,
        messages,
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: MAX_SEARCHES }],
      })
      inputTokens += res.usage.input_tokens
      outputTokens += res.usage.output_tokens
      searches += res.usage.server_tool_use?.web_search_requests ?? 0
      for (const block of res.content) {
        if (block.type === 'text') text += block.text
        if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
          for (const r of block.content) found.push({ title: r.title, url: r.url })
        }
      }
      if (res.stop_reason !== 'pause_turn') break
      messages.push({ role: 'assistant', content: res.content })
    }
  } catch (err) {
    logger.warn('article research failed', { topic: args.topic, error: String(err) })
    return { sheet: null, unavailableReason: `research failed: ${String(err)}`, cost: 0, searches, model }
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
    sheet = normaliseFactSheet(extractJson<unknown>(text), found)
  } catch (err) {
    logger.warn('research fact sheet unparseable', { topic: args.topic, error: String(err) })
  }
  return sheet
    ? { sheet, cost, searches, model }
    : { sheet: null, unavailableReason: 'research found too few verifiable facts', cost, searches, model }
}
