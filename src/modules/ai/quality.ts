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
  /** Source page texts (url → text): the article must not copy their wording. */
  sourceTexts?: Map<string, string>
  /** Other TechSahi posts: the article must not repeat one. */
  existingPosts?: Array<{ slug: string; content: string }>
}

/** Share of an article's 8-word phrases found in one source before it counts as copying. */
export const MAX_SOURCE_OVERLAP = 0.15
/** A copied run this long (words) is copying even when the overall share is low. */
export const MAX_COPIED_RUN = 40
/** Share of phrases shared with an existing post before the article counts as a repeat. */
export const MAX_POST_OVERLAP = 0.25
const SHINGLE = 8

/** Words of an article's prose: no code, headings, quotes, link targets or Sources list. */
function proseWords(md: string): string[] {
  const body = withoutCode(md).split(/^##\s+(?:Sources|References)\b/im)[0] ?? ''
  return (
    body
      .replace(/^#.*$/gm, ' ')
      .replace(/^>.*$/gm, ' ') // blockquotes are attributed quotations
      .replace(/"[^"\n]{0,400}"|“[^”\n]{0,400}”/g, ' ') // so are quoted passages
      .replace(/\]\([^)]*\)/g, ']')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
}

const phrases = (ws: string[]) => ws.slice(0, Math.max(0, ws.length - SHINGLE + 1)).map((_, i) => ws.slice(i, i + SHINGLE).join(' '))

/**
 * How much of an article's wording appears in another text: the share of its 8-word phrases
 * found there, and the longest run of copied words.
 */
export function overlap(article: string, other: string): { share: number; longestRun: number } {
  const mine = phrases(proseWords(article))
  if (!mine.length) return { share: 0, longestRun: 0 }
  const theirs = new Set(phrases(proseWords(other)))
  let shared = 0
  let run = 0
  let longest = 0
  for (const p of mine) {
    if (theirs.has(p)) {
      shared += 1
      run += 1
      longest = Math.max(longest, run + SHINGLE - 1)
    } else run = 0
  }
  return { share: shared / mine.length, longestRun: longest }
}

/** Readability problems a reader would notice: repeated sentences, run-on sentences. */
export function readabilityIssues(markdown: string): string[] {
  const body = withoutCode(markdown).split(/^##\s+(?:Sources|References)\b/im)[0] ?? ''
  // Each list item is its own unit: drop the marker and end it with a period, so a bullet list
  // isn't measured as one long sentence.
  const prose = body
    .split('\n')
    .filter((l) => l.trim() && !/^\s*(#|\||>)/.test(l))
    .map((l) => {
      const item = l.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
      return item !== l && !/[.!?:]\s*$/.test(item) ? `${item.trimEnd()}.` : item
    })
    .join(' ')
    .replace(/\]\([^)]*\)/g, ']')
  const sentences = prose.split(/(?<=[.!?:])\s+(?=[A-Z0-9"“(*_])/).map((x) => x.trim()).filter(Boolean)
  const lengths = sentences.map(words)
  const issues: string[] = []
  const seen = new Map<string, number>()
  for (const sentence of sentences) {
    if (words(sentence) < 8) continue
    const key = sentence.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  const repeated = [...seen.values()].filter((n) => n > 1).length
  if (repeated) issues.push(`${repeated} sentence(s) repeated word for word`)
  const long = lengths.filter((n) => n > 45).length
  if (long >= 4) issues.push(`${long} very long sentences (over 45 words)`)
  const avg = lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : 0
  if (lengths.length >= 10 && avg > 30) issues.push(`average sentence length ${Math.round(avg)} words (hard to read)`)
  return issues
}

const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, '')
  } catch {
    return u
  }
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
  for (const [url, source] of opts.sourceTexts ?? []) {
    const o = overlap(markdown, source)
    if (o.share > MAX_SOURCE_OVERLAP || o.longestRun >= MAX_COPIED_RUN) {
      softFailures.push(
        `copies wording from ${hostOf(url)} (${Math.round(o.share * 100)}% of phrases, longest passage ${o.longestRun} words) — rewrite in our own words or quote and attribute it`,
      )
    }
  }
  for (const post of opts.existingPosts ?? []) {
    const o = overlap(markdown, post.content)
    if (o.share > MAX_POST_OVERLAP) {
      softFailures.push(`repeats ${Math.round(o.share * 100)}% of the existing post /blog/${post.slug}`)
    }
  }
  softFailures.push(...readabilityIssues(markdown))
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
  /** Claims whose price/percentage/version comes from a page older than 18 months (ai/claims.ts). */
  outdatedClaims?: number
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
  if (args.outdatedClaims) {
    reasons.push(
      `${args.outdatedClaims} claim(s) take prices, percentages or versions from pages over 18 months old — confirm they're current`,
    )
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
