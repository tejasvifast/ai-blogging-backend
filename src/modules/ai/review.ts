import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { extractJson } from '../../utils/json'
import {
  checkBenchmarks,
  extractClaims,
  pageCache,
  summariseClaims,
  verifyClaims,
  type VerifiedClaim, type FetchPage } from './factcheck'
import { FACTCHECK_SYSTEM, factCheckPrompt } from './prompts/factcheck.prompt'
import { EDITORIAL_SCHEMA, FACTCHECK_SCHEMA, JUDGE, judgeWithRetry } from './judge'
import { EDITORIAL_SYSTEM, editorialPrompt } from './prompts/editorial.prompt'
import { generate } from './providers'
import type { AIProviderName, GenerateResult } from './providers/types'
import {
  checkArticleQuality,
  decideReview,
  type EditorialScores,
  type FactCheckFinding,
  type QualityReport,
  type ReviewDecision,
} from './quality'
import { formatFactSheet, type ArticleType, type FactSheet, type ResearchFact, type ResearchSource } from './research'
import { articleClaimRows, countOutdated, type ClaimRow } from './claims'

/**
 * The editorial review of one article: deterministic gate + claim-by-claim source check +
 * a separate fact-check pass + the editorial checklist → PASS / NEEDS_REVISION / FAIL.
 * Used after generation and by the admin "Re-run review" action.
 */
export interface ArticleReviewResult {
  status: ReviewDecision
  reasons: string[]
  report: QualityReport
  claims: VerifiedClaim[]
  unattributedBenchmarks: string[]
  factCheck: FactCheckFinding[] | null
  summary: ReturnType<typeof summariseClaims>
  /** Claim records: status, confidence, source passage and date (ai/claims.ts). */
  records: ClaimRow[]
}

const MAX_FACTCHECK_CLAIMS = 40
/** Evidence sent to the fact check (~6k tokens), so the prompt always fits the context. */
const MAX_EVIDENCE_CHARS = 24_000
const VERDICTS = new Set(['supported', 'overstated', 'unsupported'])

/** Separate fact-check pass on the research model. Null if unusable (the review then needs a human). */
/**
 * Evidence for posts without stored research (older articles): for each claim, the text
 * around its figure on the page it cites, taken from pages we downloaded ourselves.
 */
async function evidenceFromPages(claims: VerifiedClaim[], fetchPage: FetchPage): Promise<string> {
  const lines: string[] = []
  for (const c of claims.slice(0, MAX_FACTCHECK_CLAIMS)) {
    for (const url of c.urls.slice(0, 1)) {
      const page = await fetchPage(url)
      if (page.status !== 'ok') continue
      const fig = c.figures.find((f) => page.text.includes(f)) ?? c.figures[0] ?? ''
      const at = fig ? Math.max(0, page.text.indexOf(fig) - 250) : 0
      lines.push(`- ${url}: "…${page.text.slice(at, at + 500)}…"`)
    }
  }
  return lines.join('\n')
}

async function runFactCheck(
  topic: string,
  claims: VerifiedClaim[],
  evidence: string | null,
  onUsage?: (r: GenerateResult) => void,
): Promise<FactCheckFinding[] | null> {
  if (!claims.length) return []
  if (!evidence) return null
  // A separate call with its own role; on the local setup the helper model if one is set,
  // deterministic and schema-constrained (valid JSON, same verdict on every review).
  const local = env.DEFAULT_AI_PROVIDER === 'local'
  try {
    return await judgeWithRetry('fact-check pass', async (seed) => {
      const res = await generate({
        ...(local
          ? { provider: 'local' as const, model: env.LOCAL_AI_HELPER_MODEL || env.LOCAL_AI_MODEL, jsonSchema: FACTCHECK_SCHEMA, ...JUDGE, seed }
          : { model: env.RESEARCH_AI_MODEL }),
        system: FACTCHECK_SYSTEM,
        messages: factCheckPrompt({
          topic,
          claims: claims.slice(0, MAX_FACTCHECK_CLAIMS),
          evidence: evidence.slice(0, MAX_EVIDENCE_CHARS),
        }),
        maxTokens: 3000,
      })
      onUsage?.(res)
      const json = extractJson<{ findings?: unknown[] }>(res.text)
      const findings = (json.findings ?? [])
        .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === 'object')
        .filter((f) => VERDICTS.has(String(f.verdict)))
        .map((f) => ({
          claim: String(f.claim ?? '').slice(0, 300),
          verdict: f.verdict as FactCheckFinding['verdict'],
          why: String(f.why ?? '').slice(0, 300),
        }))
      // Claims to check but no verdicts back: the pass didn't happen — never read it as "all fine".
      if (!findings.length) throw new Error(`fact-check pass returned no findings for ${claims.length} claim(s)`)
      return findings
    })
  } catch (err) {
    logger.warn('fact-check pass failed', { topic, error: String(err) })
    return null
  }
}

const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9][a-z0-9.%$₹-]{2,}/g) ?? [])

/** True when one sentence of the article carries at least 60% of the claim's words. */
export function madeInArticle(claim: string, article: string): boolean {
  const want = words(claim)
  if (want.size < 3) return false
  return article.split(/(?<=[.!?])\s+|\n+/).some((sentence) => {
    const have = words(sentence)
    let hit = 0
    for (const w of want) if (have.has(w)) hit++
    return hit / want.size >= 0.6
  })
}

/** Editorial checklist pass (writer-side model). Null if the model's reply is unusable. */
export async function scoreEditorial(
  topic: string,
  article: string,
  factSheet: string | null,
  onUsage?: (r: GenerateResult) => void,
  provider?: AIProviderName,
): Promise<EditorialScores | null> {
  // The checklist judges the article body; the Sources list adds nothing to judge.
  const body = article.split(/^##\s+(?:Sources|References)\b/im)[0] ?? article
  const local = (provider ?? env.DEFAULT_AI_PROVIDER) === 'local'
  try {
    const s = await judgeWithRetry('editorial checklist', async (seed) => {
      const res = await generate({
        ...(provider ? { provider } : {}),
        ...(local ? { jsonSchema: EDITORIAL_SCHEMA, ...JUDGE, seed } : {}),
        system: EDITORIAL_SYSTEM,
        messages: editorialPrompt({ topic, article: body, factSheet }),
        maxTokens: 800,
      })
      onUsage?.(res)
      return extractJson<EditorialScores>(res.text)
    })
    const num = (v: unknown) => (typeof v === 'number' ? v : Number(v) || 0)
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String).slice(0, 20) : [])
    return {
      originality: num(s.originality),
      accuracy: num(s.accuracy),
      searchIntent: num(s.searchIntent),
      readability: num(s.readability),
      transparency: num(s.transparency),
      practicalValue: num(s.practicalValue),
      // Only claims the article actually makes (models sometimes list ones it doesn't).
      unsupportedClaims: list(s.unsupportedClaims).filter((c) => madeInArticle(c, body)),
      uncertainties: list(s.uncertainties),
      ...(typeof s.primaryKeyword === 'string' ? { primaryKeyword: s.primaryKeyword } : {}),
      secondaryKeywords: list(s.secondaryKeywords),
    }
  } catch (err) {
    logger.warn('editorial checklist failed', { topic, error: String(err) })
    return null
  }
}

export async function reviewArticle(args: {
  topic: string
  content: string
  /** Research the article was written from (null for hand-written or re-reviewed posts). */
  sheet: FactSheet | null
  /** Page texts already read by the research step (avoids re-fetching, works for bot-blocked sites). */
  pageTexts?: Map<string, string>
  scores: EditorialScores | null
  expectedH2s?: string[]
  onUsage?: (r: GenerateResult) => void
  /**
   * Posts written before research was stored (or by hand): skip the fact-check pass
   * instead of failing it — their claims are still checked against the cited pages.
   */
  allowWithoutResearch?: boolean
  /**
   * false = free checks only (gate, claim-vs-source, benchmarks): no fact-check pass, no
   * checklist. Used at generation while AUTO_REVIEW is off; the editor runs the full review.
   */
  paidChecks?: boolean
  /** Other posts, so an article that repeats one is held. */
  existingPosts?: Array<{ slug: string; content: string }>
  /** Source pages with dates and kinds (defaults to the research sheet's sources). */
  sources?: ResearchSource[]
}): Promise<ArticleReviewResult> {
  const report = checkArticleQuality(args.content, {
    ...(args.sheet ? { allowedSources: args.sheet.sources.map((s) => s.url) } : {}),
    ...(args.expectedH2s ? { expectedH2s: args.expectedH2s } : {}),
    ...(args.pageTexts?.size ? { sourceTexts: args.pageTexts } : {}),
    ...(args.existingPosts?.length ? { existingPosts: args.existingPosts } : {}),
  })
  const unattributedBenchmarks = checkBenchmarks(args.content)
  // Keep the texts of every page read, for the claim records' evidence passages.
  const readTexts = new Map(args.pageTexts ?? [])
  const cached = pageCache(args.pageTexts)
  const fetchPage: FetchPage = async (url) => {
    const page = await cached(url)
    if (page.status === 'ok') readTexts.set(url, page.text)
    return page
  }
  const claims = await verifyClaims(extractClaims(args.content), fetchPage)
  const paid = args.paidChecks !== false
  // Evidence: the research facts, or — for older posts without stored research, on the free
  // local model — excerpts from the cited pages themselves.
  const evidence = args.sheet
    ? args.sheet.facts
        .map((f) => `- ${f.claim} — ${f.source}${f.evidence ? `\n  quote: "${f.evidence}"` : ''}`)
        .join('\n')
    : env.DEFAULT_AI_PROVIDER === 'local'
      ? await evidenceFromPages(claims, fetchPage)
      : null
  const factCheck =
    !paid || (!evidence && args.allowWithoutResearch)
      ? []
      : await runFactCheck(args.topic, claims, evidence, args.onUsage)
  const records = articleClaimRows({
    claims,
    factCheck,
    sources: args.sources ?? args.sheet?.sources ?? [],
    pageTexts: readTexts,
  })
  const decision = decideReview({
    report,
    scores: args.scores,
    claims,
    unattributedBenchmarks,
    factCheck,
    outdatedClaims: countOutdated(records),
  })
  // Free-only review: the checklist wasn't skipped by failure, it wasn't run.
  const reasons = paid ? decision.reasons : decision.reasons.filter((r) => r !== 'editorial checklist unavailable')
  const status = paid ? decision.status : decision.status === 'FAIL' ? 'FAIL' : reasons.length ? 'NEEDS_REVISION' : 'PASS'
  return {
    status,
    reasons,
    report,
    claims,
    unattributedBenchmarks,
    factCheck,
    summary: summariseClaims(claims, unattributedBenchmarks),
    records,
  }
}

/** What's stored in ArticleReview.research: the brief, sources and gaps (not the page texts). */
export function researchRecord(sheet: FactSheet | null, extra: Record<string, unknown> = {}) {
  if (!sheet) return { available: false, ...extra }
  return {
    available: true,
    articleType: sheet.articleType,
    brief: sheet.brief ?? null,
    sources: sheet.sources,
    facts: sheet.facts.map((f) => ({
      claim: f.claim,
      source: f.source,
      kind: f.kind ?? 'general',
      ...(f.date ? { date: f.date } : {}),
      ...(f.evidence ? { evidence: f.evidence } : {}),
      evidenceVerified: Boolean(f.evidenceVerified),
      ...(f.benchmark ? { benchmark: f.benchmark } : {}),
    })),
    disagreements: sheet.disagreements ?? [],
    gaps: sheet.gaps ?? [],
    misconceptions: sheet.misconceptions,
    uncertainties: sheet.uncertainties,
    ...extra,
  }
}

/** Rebuild the fact sheet from a stored ArticleReview.research record (for re-reviews). */
export function sheetFromRecord(record: unknown): FactSheet | null {
  const r = record as Record<string, unknown> | null
  if (!r || r.available !== true || !Array.isArray(r.facts)) return null
  const arr = (v: unknown) => (Array.isArray(v) ? (v as string[]) : [])
  return {
    articleType: (r.articleType as ArticleType) ?? 'explainer',
    facts: r.facts as ResearchFact[],
    sources: (r.sources as FactSheet['sources']) ?? [],
    misconceptions: arr(r.misconceptions),
    uncertainties: arr(r.uncertainties),
    ...(r.brief ? { brief: r.brief as NonNullable<FactSheet['brief']> } : {}),
    disagreements: arr(r.disagreements),
    gaps: arr(r.gaps),
  }
}

/** Fact sheet text for prompts (re-exported so callers don't import research directly). */
export { formatFactSheet }
