import type { VerifiedClaim } from './factcheck'
import type { FactCheckFinding } from './quality'
import type { FactSheet, ResearchFact, ResearchSource } from './research'

/**
 * Claim records (TECHSAHI_QUALITY_STANDARDS.md §2): every factual claim with its source URL,
 * the passage that supports it, the source's date, a status and a confidence level.
 *   VERIFIED      the cited page states it (and the fact check agrees, when it ran)
 *   PARTIAL       some figures found, or the fact check says it's overstated
 *   UNSUPPORTED   no source, the source can't be read, or the figures aren't on it
 *   CONTRADICTED  the source page and the fact check both say otherwise, or sources disagree
 *   OUTDATED      a price, percentage or version from a page older than OUTDATED_MONTHS
 * Confidence is how sure we are the claim is correct as written.
 */

export type ClaimStatus = 'VERIFIED' | 'PARTIAL' | 'UNSUPPORTED' | 'CONTRADICTED' | 'OUTDATED'
export type ClaimConfidence = 'HIGH' | 'MEDIUM' | 'LOW'

export interface ClaimRow {
  stage: 'research' | 'article' | 'crosscheck'
  text: string
  kind?: string
  url?: string
  passage?: string
  status: ClaimStatus
  confidence: ClaimConfidence
  sourceDate?: string
  note?: string
}

export const OUTDATED_MONTHS = 18
const PRIMARY = new Set(['government', 'research', 'standards', 'official'])
/** Figures that go stale: currency, percentages, versions. */
const PERISHABLE = /[$£₹€]\s?\d|\d\s?(?:%|percent)|\bv?\d+\.\d+\.\d+\b/i

/** Wording that presents a figure as still true, however old the year it names. */
const ONGOING = /\b(?:since|currently|now|today|still|as of)\b/i

/**
 * A claim that ties its figure to a past year no later than its source's ("a $3.2 billion deal in
 * 2014") reports history, not a current price, so the source's age doesn't make it stale.
 */
function historical(text: string, sourceDate: string, now: Date): boolean {
  if (ONGOING.test(text)) return false
  const sourceYear = new Date(sourceDate).getUTCFullYear()
  return [...text.matchAll(/\b(?:19|20)\d{2}\b/g)].some((m) => {
    const year = Number(m[0])
    return year <= sourceYear && year < now.getUTCFullYear() - 1
  })
}

const canonical = (url: string) => url.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()
const monthsSince = (iso: string, now: Date) => (now.getTime() - new Date(iso).getTime()) / (30.44 * 864e5)

/** Source pages by canonical URL (research sources carry dates and kinds). */
export function sourceIndex(sources: ResearchSource[] = []): Map<string, ResearchSource> {
  return new Map(sources.map((s) => [canonical(s.url), s]))
}

const dateOf = (s: ResearchSource | undefined) => s?.modifiedAt ?? s?.publishedAt

/** Text around the first figure of a claim on its page (the evidence a reader can check). */
export function passageFor(claim: Pick<VerifiedClaim, 'figures'>, pageText: string | undefined): string | undefined {
  if (!pageText) return undefined
  for (const fig of claim.figures) {
    // Figures are normalised ("1484"); pages print them with separators ("1,484", "2,99,900").
    const at = pageText.search(new RegExp(`(?<![\\d,.])${[...fig].map((c) => (c === '.' ? '\\.' : c)).join(',?')}(?![\\d])`))
    if (at >= 0) return pageText.slice(Math.max(0, at - 200), Math.max(0, at - 200) + 400).trim()
  }
  return undefined
}

const sameClaim = (a: string, b: string) => a.includes(b.slice(0, 40)) || b.includes(a.slice(0, 40))

/** Status and confidence of one article claim. */
export function articleClaimStatus(
  claim: VerifiedClaim,
  finding: FactCheckFinding | undefined,
  source: ResearchSource | undefined,
  now = new Date(),
): { status: ClaimStatus; confidence: ClaimConfidence; note?: string } {
  switch (claim.verdict) {
    case 'unsourced':
      return { status: 'UNSUPPORTED', confidence: 'LOW', note: 'no source link' }
    case 'dead_link':
      return { status: 'UNSUPPORTED', confidence: 'LOW', note: 'cited page no longer exists' }
    case 'unverifiable':
      return { status: 'UNSUPPORTED', confidence: 'LOW', note: "cited page couldn't be read — check manually" }
    case 'not_found':
      if (finding?.verdict === 'unsupported') return { status: 'CONTRADICTED', confidence: 'LOW', note: finding.why || 'figures not on the source; fact check disagrees' }
      if (claim.missing.length < claim.figures.length) return { status: 'PARTIAL', confidence: 'LOW', note: `not on the page: ${claim.missing.join(', ')}` }
      return { status: 'UNSUPPORTED', confidence: 'LOW', note: `not on the page: ${claim.missing.join(', ')}` }
    case 'verified': {
      if (finding?.verdict === 'overstated') return { status: 'PARTIAL', confidence: 'MEDIUM', note: finding.why || 'overstated' }
      if (finding?.verdict === 'unsupported') return { status: 'PARTIAL', confidence: 'LOW', note: finding.why || 'figures on the page, but the claim goes further' }
      const dated = dateOf(source)
      if (dated && PERISHABLE.test(claim.text) && monthsSince(dated, now) > OUTDATED_MONTHS && !historical(claim.text, dated, now)) {
        return { status: 'OUTDATED', confidence: 'MEDIUM', note: `source dated ${dated.slice(0, 10)} — confirm it's still current` }
      }
      const primary = source?.kind ? PRIMARY.has(source.kind) : false
      return { status: 'VERIFIED', confidence: finding?.verdict === 'supported' && (primary || !source?.kind) ? 'HIGH' : 'MEDIUM' }
    }
  }
}

/** Records for the claims found in a written article. */
export function articleClaimRows(args: {
  claims: VerifiedClaim[]
  factCheck: FactCheckFinding[] | null
  sources?: ResearchSource[]
  pageTexts?: Map<string, string>
  now?: Date
}): ClaimRow[] {
  const index = sourceIndex(args.sources)
  const texts = new Map([...(args.pageTexts ?? new Map<string, string>())].map(([u, t]) => [canonical(u), t]))
  return args.claims.map((c) => {
    const url = c.checkedUrl ?? c.urls[0]
    const source = url ? index.get(canonical(url)) : undefined
    const finding = (args.factCheck ?? []).find((f) => sameClaim(c.text, f.claim))
    const { status, confidence, note } = articleClaimStatus(c, finding, source, args.now)
    const passage = url ? passageFor(c, texts.get(canonical(url))) : undefined
    const sourceDate = dateOf(source)
    return {
      stage: 'article' as const,
      text: c.text,
      status,
      confidence,
      ...(url ? { url } : {}),
      ...(passage ? { passage } : {}),
      ...(sourceDate ? { sourceDate } : {}),
      ...(note ? { note } : {}),
    }
  })
}

/** Records for the research facts: the ones kept, plus the ones dropped as outdated/contradicted. */
export function researchClaimRows(
  sheet: FactSheet | null,
  rejected: Array<ResearchFact & { status: 'OUTDATED' | 'CONTRADICTED'; note: string }> = [],
): ClaimRow[] {
  const index = sourceIndex(sheet?.sources)
  const row = (f: ResearchFact, status: ClaimStatus, confidence: ClaimConfidence, note?: string): ClaimRow => {
    const source = index.get(canonical(f.source))
    const sourceDate = dateOf(source)
    return {
      stage: 'research',
      text: f.claim,
      ...(f.kind ? { kind: f.kind } : {}),
      url: f.source,
      ...(f.evidence ? { passage: f.evidence } : {}),
      status,
      confidence,
      ...(sourceDate ? { sourceDate } : {}),
      ...(note ? { note } : {}),
    }
  }
  const kept = (sheet?.facts ?? []).map((f) => {
    if (!f.evidenceVerified) return row(f, 'UNSUPPORTED', 'LOW', "quote not found on the source page")
    const primary = index.get(canonical(f.source))?.kind
    const vendor = f.benchmark?.independence === 'vendor' ? 'vendor claim — attribute it' : undefined
    return row(f, 'VERIFIED', primary && PRIMARY.has(primary) ? 'HIGH' : 'MEDIUM', vendor)
  })
  return [...kept, ...rejected.map((f) => row(f, f.status, f.status === 'OUTDATED' ? 'MEDIUM' : 'LOW', f.note))]
}

/** Claims marked OUTDATED (counted by the review decision). */
export const countOutdated = (rows: ClaimRow[]) => rows.filter((r) => r.status === 'OUTDATED').length
