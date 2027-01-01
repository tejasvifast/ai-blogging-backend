import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { extractJson } from '../../utils/json'
import { extractClaims, pageNumbers, type Claim } from './factcheck'
import { passageFor, sourceIndex, type ClaimRow } from './claims'
import { generate } from './providers'
import { CROSSCHECK_SCHEMA, JUDGE, judgeWithRetry } from './judge'
import type { ResearchSource } from './research'
import { STOPWORDS, cleanTopic, isRelevant, topicTerms } from './research.web'
import { PRIMARY_KINDS, host, readPage, type WebPage } from './webpage'
import { searchWeb, type SearchHit } from './websearch'

/**
 * Post-write cross-check on the free local model (TECHSAHI_QUALITY_STANDARDS.md §2): after the
 * article is written, every claim with a figure is looked up again on the web, independently of
 * the page it cites. A claim is CORROBORATED when another site states the same figures,
 * SINGLE_SOURCE when only its own (primary) page does, CONTRADICTED when another relevant page
 * states something different, NOT_FOUND otherwise. Contradictions block publishing; so does an
 * article whose claims mostly rest on unconfirmed secondary pages.
 */

export type CrossStatus = 'CORROBORATED' | 'SINGLE_SOURCE' | 'CONTRADICTED' | 'NOT_FOUND'

export interface CrossCheckedClaim {
  text: string
  status: CrossStatus
  /** The independent page that corroborated or contradicted the claim. */
  url?: string
  passage?: string
  why?: string
}

export interface CrossCheckResult {
  claims: CrossCheckedClaim[]
  /** Reasons that keep the article from passing (empty = nothing blocks). */
  blocking: string[]
  /** Lines for the automatic revision (what to fix and why). */
  problems: string[]
  rows: ClaimRow[]
  log: string[]
}

export interface CrossCheckDeps {
  search?: (query: string) => Promise<SearchHit[]>
  read?: (url: string) => Promise<WebPage>
  judge?: (claim: string, passage: string) => Promise<{ verdict: 'supports' | 'contradicts' | 'unrelated'; why: string } | null>
}

/** Claims looked up per article (each costs a search and up to two page reads). */
const MAX_CLAIMS = 12
const PAGES_PER_CLAIM = 2
/** More than this share of claims unconfirmed (secondary page only) holds the article. */
const MAX_UNCONFIRMED_SHARE = 0.5

const JUDGE_SYSTEM =
  'You compare a claim from an article with a passage from another web page. Reply with ONLY JSON: {"verdict":"supports"|"contradicts"|"unrelated","why":"one short sentence"}. "supports": the passage states the same fact. "contradicts": the passage states a different number, date or fact about the same thing. "unrelated": anything else, including when unsure.'

async function localJudge(claim: string, passage: string) {
  try {
    const out = await judgeWithRetry('cross-check judge', async (seed) => {
      const res = await generate({
        provider: 'local',
        model: env.LOCAL_AI_HELPER_MODEL || env.LOCAL_AI_MODEL,
        // Today's date, or the model calls sourced events after its training cutoff "future".
        system: `Today's date is ${new Date().toISOString().slice(0, 10)}; dates up to today are in the past. ${JUDGE_SYSTEM}`,
        messages: [{ role: 'user', content: `CLAIM: ${claim}\n\nPASSAGE: """${passage}"""` }],
        maxTokens: 200,
        jsonSchema: CROSSCHECK_SCHEMA,
        ...JUDGE,
        seed,
      })
      return extractJson<{ verdict?: string; why?: string }>(res.text)
    })
    const verdict = out.verdict === 'supports' || out.verdict === 'contradicts' ? out.verdict : 'unrelated'
    return { verdict, why: String(out.why ?? '').slice(0, 200) } as const
  } catch (err) {
    logger.warn('cross-check judge failed', { error: String(err) })
    return null
  }
}

/** Search words for a claim: its distinctive words (link labels stripped) plus its figures. */
export function claimQuery(claim: Claim, topic: string): string {
  const words = (claim.text.replace(/\([^)]*\)/g, ' ').toLowerCase().match(/[a-z][a-z0-9.+-]{3,}/g) ?? []).filter(
    (w) => !STOPWORDS.has(w),
  )
  const distinct = [...new Set(words)].slice(0, 8)
  const anchor = topicTerms(topic).slice(0, 3).filter((t) => !distinct.includes(t))
  return [...anchor, ...distinct, ...claim.figures.slice(0, 2)].join(' ').slice(0, 200)
}

export async function crossCheckArticle(args: {
  topic: string
  content: string
  sources: ResearchSource[]
  deps?: CrossCheckDeps
}): Promise<CrossCheckResult> {
  const search = args.deps?.search ?? ((q: string) => searchWeb(q, 'web', { max: 6 }))
  const read = args.deps?.read ?? readPage
  const judge = args.deps?.judge ?? localJudge
  const index = sourceIndex(args.sources)
  const terms = topicTerms(cleanTopic(args.topic))
  const log: string[] = []
  const pages = new Map<string, Promise<WebPage>>()
  const readOnce = (url: string) => {
    if (!pages.has(url)) pages.set(url, read(url))
    return pages.get(url)!
  }
  const isPrimary = (url: string) => {
    const kind = index.get(url.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase())?.kind
    return Boolean(kind && PRIMARY_KINDS.includes(kind))
  }

  // Sourced claims only (unsourced ones are already flagged by the review); dedupe by text.
  const seen = new Set<string>()
  const claims = extractClaims(args.content)
    .filter((c) => c.urls.length && !seen.has(c.text) && seen.add(c.text))
    .slice(0, MAX_CLAIMS)

  const results: CrossCheckedClaim[] = []
  for (const claim of claims) {
    const citedHosts = new Set(claim.urls.map(host))
    let status: CrossStatus | null = null
    let found: Omit<CrossCheckedClaim, 'text' | 'status'> = {}
    const hits = (await search(claimQuery(claim, args.topic)).catch(() => [] as SearchHit[]))
      .filter((h) => !citedHosts.has(host(h.url)))
      .filter((h) => isRelevant(`${h.title} ${h.snippet}`, terms) || claim.figures.some((f) => h.snippet.includes(f)))
      .slice(0, PAGES_PER_CLAIM)
    for (const hit of hits) {
      const page = await readOnce(hit.url).catch(() => null)
      if (!page || page.status !== 'ok' || !isRelevant(page.fullText, terms)) continue
      const nums = pageNumbers(page.fullText)
      const present = claim.figures.filter((f) => nums.has(f))
      if (present.length === claim.figures.length) {
        status = 'CORROBORATED'
        const passage = passageFor(claim, page.fullText)
        found = { url: page.finalUrl, ...(passage ? { passage } : {}) }
        break
      }
      // Some figures differ or are missing: ask the local model about the passage.
      const passage = passageFor(claim, page.fullText)
      if (!present.length || !passage) continue
      const verdict = await judge(claim.text, passage)
      if (verdict?.verdict === 'supports') {
        status = 'CORROBORATED'
        found = { url: page.finalUrl, passage, why: verdict.why }
        break
      }
      if (verdict?.verdict === 'contradicts' && status !== 'CONTRADICTED') {
        status = 'CONTRADICTED'
        found = { url: page.finalUrl, passage, why: verdict.why }
      }
    }
    if (!status) status = claim.urls.some(isPrimary) ? 'SINGLE_SOURCE' : 'NOT_FOUND'
    results.push({ text: claim.text, status, ...found })
    log.push(`${status}: ${claim.text.slice(0, 90)}${found.url ? ` (${host(found.url)})` : ''}`)
  }

  const contradicted = results.filter((r) => r.status === 'CONTRADICTED')
  const unconfirmed = results.filter((r) => r.status === 'NOT_FOUND')
  const blocking: string[] = []
  if (contradicted.length) blocking.push(`cross-check: ${contradicted.length} claim(s) contradicted by another source`)
  if (results.length >= 3 && unconfirmed.length / results.length > MAX_UNCONFIRMED_SHARE) {
    blocking.push(
      `cross-check: only ${results.length - unconfirmed.length} of ${results.length} claims confirmed by a primary page or a second site`,
    )
  }
  const problems = [
    ...contradicted.map((r) => `- "${r.text}" — another source states otherwise${r.why ? ` (${r.why})` : ''}: ${r.url}`),
    ...(blocking.length
      ? unconfirmed.map((r) => `- "${r.text}" — no primary page or second site confirms this figure; attribute it to its source in the sentence or remove it`)
      : []),
  ]
  const rows: ClaimRow[] = results.map((r) => ({
    stage: 'crosscheck',
    text: r.text,
    status: r.status === 'CONTRADICTED' ? 'CONTRADICTED' : r.status === 'NOT_FOUND' ? 'UNSUPPORTED' : 'VERIFIED',
    confidence: r.status === 'CORROBORATED' ? 'HIGH' : r.status === 'SINGLE_SOURCE' ? 'MEDIUM' : 'LOW',
    ...(r.url ? { url: r.url } : {}),
    ...(r.passage ? { passage: r.passage } : {}),
    note: `${r.status}${r.why ? `: ${r.why}` : ''}`,
  }))
  logger.info('cross-check done', {
    topic: args.topic,
    checked: results.length,
    corroborated: results.filter((r) => r.status === 'CORROBORATED').length,
    contradicted: contradicted.length,
    unconfirmed: unconfirmed.length,
  })
  return { claims: results, blocking, problems, rows, log }
}

/** The review decision with the cross-check's blocking reasons added (a PASS becomes NEEDS_REVISION). */
export function withCrossCheck<R extends { status: 'PASS' | 'NEEDS_REVISION' | 'FAIL'; reasons: string[] }>(
  review: R,
  cross: CrossCheckResult | null,
): R {
  if (!cross?.blocking.length) return review
  return {
    ...review,
    status: review.status === 'PASS' ? 'NEEDS_REVISION' : review.status,
    reasons: [...review.reasons, ...cross.blocking],
  }
}
