import type { ResearchSource } from './research'

/**
 * Pre-publication quality gate (docs/content-rules.md §11).
 *
 * Hard failures (refusal text, invented first-person experience, placeholders)
 * mean the draft is unusable: the job fails and BullMQ retries it. Everything else
 * feeds `decideReview` (PASS / NEEDS_REVISION / FAIL) together with the claim-level
 * source check (ai/factcheck.ts) and the editorial checklist.
 */

const REFUSAL_PATTERNS = [
  /\bI don'?t have (reliable|enough|access to|specific)\b/i,
  /\bas of my (last|knowledge) (update|cutoff)\b/i,
  /\bmy (training|knowledge) (data|cutoff)\b/i,
  /\bas an AI\b/i,
  /\bI (cannot|can'?t) (provide|verify|confirm|browse)\b/i,
  /\bdoesn'?t appear to be a real\b/i,
  /\bplease provide (more )?(details|information|the specifications)\b/i,
]

const FIRST_PERSON_PATTERNS = [
  /\bI(?:'ve| have)? (tested|tried|used|bought|reviewed|spent|owned)\b/i,
  /\b(we|I) (tested|spent (weeks|days|hours|months))\b/i,
  /\bin (our|my) (testing|tests|experience|review)\b/i,
  /\bmy (nephew|niece|son|daughter|wife|husband|friend|colleague|mom|dad)\b/i,
  /\bwhen I (bought|tested|tried)\b/i,
]

// Template slots like "[Product Name]" or "[insert link]" — not editorial brackets in quotes.
const PLACEHOLDER_PATTERNS = [
  /\[(product|brand|company|model|your) name\]/i,
  /\[insert\b[^\]]*\]/i,
  /\bTODO\b/,
  /\blorem ipsum\b/i,
  /\[\[/,
]

const STORE_HOST = /(^|\.)(amazon\.(com|co\.uk|in)|flipkart\.com)$/i
const FIGURE =
  /(\d[\d,.]*\s?%|[$£₹€]\s?\d|\b\d+(\.\d+)?\s?[x×]\s(faster|slower|more|less|cheaper)\b)/i
const MD_LINK = /\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\)/g

export const MIN_EXTERNAL_SOURCES = 2
/** Any statistic/price/multiplier without a source link in its paragraph holds the article. */
export const MAX_UNSUPPORTED_FIGURES = 0
/** A section shorter than this is treated as missing (truncated or failed generation). */
export const MIN_SECTION_WORDS = 40
export const MIN_INTRO_WORDS = 20

export interface QualityReport {
  hardFailures: string[]
  softFailures: string[]
  externalSources: number
  unsupportedFigures: string[]
  /** External links that weren't among the researched sources (possible fabricated citations). */
  uncitedLinks: string[]
}

export interface QualityOptions {
  /** URLs the research step actually found; any other external link is suspect. */
  allowedSources?: string[]
  /** H2 headings the outline planned; a missing or empty one means an incomplete article. */
  expectedH2s?: string[]
}

const words = (s: string) => s.split(/\s+/).filter(Boolean).length
const normUrl = (u: string) => u.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()
const normHeading = (h: string) => h.replace(/[*_`]/g, '').trim().toLowerCase()

/** Hard failures for truncated or incomplete articles (missing/empty sections, cut-off ending). */
export function checkCompleteness(markdown: string, expectedH2s: string[] = []): string[] {
  const problems: string[] = []
  const text = withoutCode(markdown)
  const parts = text.split(/^##\s+/m)
  if (words(parts[0] ?? '') < MIN_INTRO_WORDS) problems.push('missing or too-short introduction')
  const sections = new Map(
    parts.slice(1).map((p) => {
      const [heading = '', ...rest] = p.split('\n')
      return [normHeading(heading), rest.join('\n')] as const
    }),
  )
  for (const h2 of expectedH2s) {
    const body = sections.get(normHeading(h2))
    if (body === undefined) problems.push(`missing section "${h2}"`)
    else if (words(body) < MIN_SECTION_WORDS) problems.push(`section "${h2}" is nearly empty`)
  }
  const end = text.replace(/\s+$/, '')
  // Sources lists, tables and disclosures end without full stops; prose must not stop mid-sentence.
  const lastLine = end.split('\n').pop() ?? ''
  if (!/^\s*([-*|]|\d+\.)/.test(lastLine) && !/[.!?)"'*:\]]$/.test(end)) {
    problems.push('article ends mid-sentence (truncated output)')
  }
  return problems
}

/** Markdown with fenced code blocks removed (code isn't prose to check). */
const withoutCode = (md: string) => md.replace(/```[\s\S]*?```/g, '')

function externalSourceUrls(md: string): string[] {
  const urls = new Set<string>()
  for (const m of md.matchAll(MD_LINK)) {
    try {
      const u = new URL(m[1]!)
      if (!STORE_HOST.test(u.hostname) && !/techsahi\.com$/i.test(u.hostname)) urls.add(u.href)
    } catch {
      /* not a URL */
    }
  }
  return [...urls]
}

/** Deterministic checks on the assembled article Markdown. */
export function checkArticleQuality(markdown: string, opts: QualityOptions = {}): QualityReport {
  const text = withoutCode(markdown)
  const hardFailures: string[] = []
  const hit = (patterns: RegExp[], label: string) => {
    for (const p of patterns) {
      const m = text.match(p)
      if (m) {
        hardFailures.push(`${label}: "${m[0]}"`)
        return
      }
    }
  }
  hit(REFUSAL_PATTERNS, 'model refusal or meta text')
  hit(FIRST_PERSON_PATTERNS, 'invented first-person experience')
  hit(PLACEHOLDER_PATTERNS, 'placeholder text')
  if (opts.expectedH2s) hardFailures.push(...checkCompleteness(markdown, opts.expectedH2s))

  const external = externalSourceUrls(text)
  const externalSources = external.length
  const allowed = opts.allowedSources ? new Set(opts.allowedSources.map(normUrl)) : null
  const uncitedLinks = allowed ? external.filter((u) => !allowed.has(normUrl(u))) : []
  const unsupportedFigures = text
    .split(/\n{2,}/)
    .filter((p) => !/^\s*#/.test(p) && FIGURE.test(p) && !/\]\(https?:\/\//.test(p))
    .map((p) => p.trim().slice(0, 120))

  const softFailures: string[] = []
  if (externalSources < MIN_EXTERNAL_SOURCES) {
    softFailures.push(`only ${externalSources} external source(s) (need ${MIN_EXTERNAL_SOURCES}+)`)
  }
  if (unsupportedFigures.length > MAX_UNSUPPORTED_FIGURES) {
    softFailures.push(
      `${unsupportedFigures.length} paragraphs state figures without a linked source`,
    )
  }
  if (uncitedLinks.length) {
    softFailures.push(
      `${uncitedLinks.length} link(s) not found by the research (possible fabricated citations)`,
    )
  }
  return { hardFailures, softFailures, externalSources, unsupportedFigures, uncitedLinks }
}

/**
 * Append a "Sources" section listing the research sources the article actually
 * links to (in first-use order). Returns the Markdown unchanged if none are used
 * or the article already has a Sources heading.
 */
export function appendSourcesSection(markdown: string, sources: ResearchSource[]): string {
  if (/^##\s+(sources|references)\b/im.test(markdown)) return markdown
  const linked = externalSourceUrls(markdown)
  const byUrl = new Map(sources.map((s) => [s.url, s]))
  const used = linked.map((u) => byUrl.get(u)).filter((s): s is ResearchSource => Boolean(s))
  if (used.length === 0) return markdown
  const list = used.map(
    (s) => `- [${s.title.replace(/[[\]]/g, '') || new URL(s.url).hostname}](${s.url})`,
  )
  return `${markdown.trimEnd()}\n\n## Sources\n\n${list.join('\n')}`
}

export interface EditorialScores {
  originality: number
  accuracy: number
  searchIntent: number
  readability: number
  transparency: number
  /** A worked example, correct command/code, decision checklist or "when not to use". */
  practicalValue: number
  unsupportedClaims: string[]
  uncertainties: string[]
  primaryKeyword?: string
  secondaryKeywords?: string[]
}

export type ReviewDecision = 'PASS' | 'NEEDS_REVISION' | 'FAIL'

/** Lowest acceptable editorial-checklist score (1–5 scale). */
export const MIN_EDITORIAL_SCORE = 3
/** Accuracy comes first (standards §1 rule 17): a PASS needs at least 4/5 for it. */
export const MIN_ACCURACY_SCORE = 4
export const MAX_UNSUPPORTED_CLAIMS = 2
/** Above this share of claims whose sources couldn't be read, a human must check them. */
export const MAX_UNVERIFIABLE_SHARE = 0.2

/** One claim as judged by the separate fact-check pass (advisory: it can only lower a verdict). */
export interface FactCheckFinding {
  claim: string
  verdict: 'supported' | 'unsupported' | 'overstated'
  why: string
}

/** Minimal claim shape the decision needs (see ai/factcheck.ts). */
export interface ClaimVerdictLike {
  text: string
  verdict: 'verified' | 'not_found' | 'unverifiable' | 'unsourced' | 'dead_link'
}

/**
 * Editorial review decision (TECHSAHI_QUALITY_STANDARDS.md §2):
 *   FAIL            unusable text, fabricated citations, or a figure the fact check and the
 *                   source page both contradict
 *   NEEDS_REVISION  anything a human must fix or confirm first
 *   PASS            research, sources, claims and editorial checklist all clear
 * Neither NEEDS_REVISION nor FAIL is ever published automatically.
 */
export function decideReview(args: {
  report: QualityReport
  scores: EditorialScores | null
  claims: ClaimVerdictLike[]
  unattributedBenchmarks: string[]
  factCheck: FactCheckFinding[] | null
}): { status: ReviewDecision; reasons: string[] } {
  const { report, scores, claims, unattributedBenchmarks, factCheck } = args
  const fail: string[] = [...report.hardFailures]
  if (report.uncitedLinks.length) {
    fail.push(
      `${report.uncitedLinks.length} link(s) not found by the research (possible fabricated citations)`,
    )
  }
  const notFound = claims.filter((c) => c.verdict === 'not_found')
  const contradicted = (factCheck ?? []).filter(
    (f) =>
      f.verdict === 'unsupported' &&
      notFound.some(
        (c) => c.text.includes(f.claim.slice(0, 40)) || f.claim.includes(c.text.slice(0, 40)),
      ),
  )
  if (contradicted.length)
    fail.push(`${contradicted.length} claim(s) contradicted by their source and the fact check`)
  if (fail.length) return { status: 'FAIL', reasons: fail }

  const reasons = report.softFailures.filter((r) => !/possible fabricated citations/.test(r))
  const count = (v: ClaimVerdictLike['verdict']) => claims.filter((c) => c.verdict === v).length
  // Nothing checkable found: the checks had nothing to verify, which is not the same as verified.
  if (!claims.length) reasons.push('no checkable claims found — a human must verify the facts')
  if (notFound.length)
    reasons.push(`${notFound.length} claim(s) with figures not found on the cited page`)
  if (count('unsourced')) reasons.push(`${count('unsourced')} claim(s) without a source link`)
  if (count('dead_link')) reasons.push(`${count('dead_link')} claim(s) citing a dead page`)
  const unverifiable = count('unverifiable')
  if (claims.length && unverifiable / claims.length > MAX_UNVERIFIABLE_SHARE) {
    reasons.push(
      `${unverifiable} of ${claims.length} claims cite pages that couldn't be read — check them manually`,
    )
  }
  if (unattributedBenchmarks.length) {
    reasons.push(`${unattributedBenchmarks.length} benchmark claim(s) without who measured them`)
  }
  if (factCheck === null) reasons.push('fact-check pass unavailable')
  else {
    const weak = factCheck.filter((f) => f.verdict !== 'supported')
    if (weak.length) reasons.push(`fact check: ${weak.length} claim(s) unsupported or overstated`)
  }
  if (!scores) reasons.push('editorial checklist unavailable')
  else {
    const low = (
      [
        'originality',
        'accuracy',
        'searchIntent',
        'readability',
        'transparency',
        'practicalValue',
      ] as const
    ).filter((k) => !(scores[k] >= MIN_EDITORIAL_SCORE))
    if (low.length)
      reasons.push(`editorial checklist below ${MIN_EDITORIAL_SCORE}/5: ${low.join(', ')}`)
    else if (!(scores.accuracy >= MIN_ACCURACY_SCORE))
      reasons.push(`editorial checklist: accuracy ${scores.accuracy}/5 (needs ${MIN_ACCURACY_SCORE})`)
    if (scores.unsupportedClaims.length > MAX_UNSUPPORTED_CLAIMS) {
      reasons.push(`${scores.unsupportedClaims.length} claims not supported by the research`)
    }
  }
  return { status: reasons.length ? 'NEEDS_REVISION' : 'PASS', reasons }
}

/** Trim to `max` characters at a word boundary (meta titles/descriptions). */
export function clampAtWord(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max + 1)
  const space = cut.lastIndexOf(' ')
  return (space > max * 0.6 ? cut.slice(0, space) : t.slice(0, max)).replace(/[\s,;:–—-]+$/, '')
}
