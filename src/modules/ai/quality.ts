import type { ResearchSource } from './research'

/**
 * Pre-publication quality gate (docs/content-rules.md §11).
 *
 * Hard failures (refusal text, invented first-person experience, placeholders)
 * mean the draft is unusable: the job fails and BullMQ retries it. Soft failures
 * (missing research, too few sources, unsupported figures, weak editorial
 * scores) mean the article is saved as a DRAFT for review, never published.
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
const FIGURE = /(\d[\d,.]*\s?%|[$£₹€]\s?\d|\b\d+(\.\d+)?\s?[x×]\s(faster|slower|more|less|cheaper)\b)/i
const MD_LINK = /\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\)/g

export const MIN_EXTERNAL_SOURCES = 2
/** Paragraphs with figures but no link nearby before the article is held back. */
export const MAX_UNSUPPORTED_FIGURES = 2

export interface QualityReport {
  hardFailures: string[]
  softFailures: string[]
  externalSources: number
  unsupportedFigures: string[]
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
export function checkArticleQuality(markdown: string): QualityReport {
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

  const externalSources = externalSourceUrls(text).length
  const unsupportedFigures = text
    .split(/\n{2,}/)
    .filter((p) => !/^\s*#/.test(p) && FIGURE.test(p) && !/\]\(https?:\/\//.test(p))
    .map((p) => p.trim().slice(0, 120))

  const softFailures: string[] = []
  if (externalSources < MIN_EXTERNAL_SOURCES) {
    softFailures.push(`only ${externalSources} external source(s) (need ${MIN_EXTERNAL_SOURCES}+)`)
  }
  if (unsupportedFigures.length > MAX_UNSUPPORTED_FIGURES) {
    softFailures.push(`${unsupportedFigures.length} paragraphs state figures without a linked source`)
  }
  return { hardFailures, softFailures, externalSources, unsupportedFigures }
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
  const list = used.map((s) => `- [${s.title.replace(/[[\]]/g, '') || new URL(s.url).hostname}](${s.url})`)
  return `${markdown.trimEnd()}\n\n## Sources\n\n${list.join('\n')}`
}

export interface EditorialScores {
  originality: number
  accuracy: number
  searchIntent: number
  readability: number
  transparency: number
  unsupportedClaims: string[]
  uncertainties: string[]
  primaryKeyword?: string
  secondaryKeywords?: string[]
}

export type GateDecision = 'publish' | 'draft' | 'fail'

/** Lowest acceptable editorial-checklist score (1–5 scale). */
export const MIN_EDITORIAL_SCORE = 3
export const MAX_UNSUPPORTED_CLAIMS = 2

/** Combine research, deterministic checks and editorial scores into one decision. */
export function decidePublication(args: {
  researched: boolean
  report: QualityReport
  scores: EditorialScores | null
}): { decision: GateDecision; reasons: string[] } {
  const { researched, report, scores } = args
  if (report.hardFailures.length) return { decision: 'fail', reasons: report.hardFailures }

  const reasons = [...report.softFailures]
  if (!researched) reasons.push('research unavailable — facts not verified')
  if (!scores) reasons.push('editorial checklist unavailable')
  else {
    const low = (['originality', 'accuracy', 'searchIntent', 'readability', 'transparency'] as const).filter(
      (k) => !(scores[k] >= MIN_EDITORIAL_SCORE),
    )
    if (low.length) reasons.push(`editorial checklist below ${MIN_EDITORIAL_SCORE}/5: ${low.join(', ')}`)
    if (scores.unsupportedClaims.length > MAX_UNSUPPORTED_CLAIMS) {
      reasons.push(`${scores.unsupportedClaims.length} claims not supported by the research`)
    }
  }
  return { decision: reasons.length ? 'draft' : 'publish', reasons }
}

/** Trim to `max` characters at a word boundary (meta titles/descriptions). */
export function clampAtWord(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max + 1)
  const space = cut.lastIndexOf(' ')
  return (space > max * 0.6 ? cut.slice(0, space) : t.slice(0, max)).replace(/[\s,;:–—-]+$/, '')
}
