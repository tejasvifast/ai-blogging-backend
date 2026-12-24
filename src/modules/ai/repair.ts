import { extractJson, salvageArrayObjects } from '../../utils/json'
import { BENCHMARK_PHRASE, type VerifiedClaim } from './factcheck'
import type { FactCheckFinding } from './quality'
import type { FactSheet } from './research'
import { madeInArticle } from './review'

/**
 * Fixing a held article without rewriting it (TECHSAHI_QUALITY_STANDARDS.md §2):
 * - the writer returns exact find → replace edits, which are applied here (patch mode keeps
 *   everything it didn't touch byte-for-byte and costs a fraction of a full rewrite);
 * - as a last, model-free step, sentences that still can't be verified are removed —
 *   accuracy before length — as long as the article stays complete.
 */

export interface Edit {
  find: string
  replace: string
}

/** Edits from the writer's reply ({"edits":[{find, replace}]}); malformed entries are dropped. */
export function parseEdits(raw: string): Edit[] {
  let list: Array<Record<string, unknown>>
  try {
    list = extractJson<{ edits?: Array<Record<string, unknown>> }>(raw).edits ?? []
  } catch {
    list = salvageArrayObjects(raw, 'edits')
  }
  return list
    .filter((e) => typeof e.find === 'string' && e.find.trim().length >= 12 && typeof e.replace === 'string')
    .map((e) => ({ find: String(e.find), replace: String(e.replace) }))
}

/** Apply edits whose `find` occurs exactly once; others are skipped (never guess where they go). */
export function applyEdits(markdown: string, edits: Edit[]): { text: string; applied: number } {
  let text = markdown
  let applied = 0
  for (const { find, replace } of edits) {
    const at = text.indexOf(find)
    if (at < 0 || text.indexOf(find, at + 1) >= 0) continue
    text = text.slice(0, at) + replace + text.slice(at + find.length)
    applied++
  }
  return { text: tidy(text), applied }
}

/** Remove what deleting text leaves behind: empty bullets, doubled spaces, extra blank lines. */
function tidy(markdown: string): string {
  return markdown
    .split('\n')
    .filter((line) => !/^\s*(?:[-*+]|\d+\.)\s*$/.test(line))
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').replace(/\s+([.,;:])/g, '$1').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const sentencesOf = (paragraph: string) => paragraph.split(/(?<=[.!?])\s+(?=[A-Z0-9*"“([])/)

const wordCount = (md: string) => md.split(/\s+/).filter(Boolean).length

/** Visible text of Markdown (link targets dropped), whitespace collapsed — as claims store it. */
const visible = (md: string) => md.replace(/\]\([^)]*\)/g, ']').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim()

/**
 * Sentences that are still flagged after the revision rounds: a figure not on the cited page,
 * a claim the fact check found unsupported or overstated, a performance figure without who
 * measured it. Table rows and headings are never touched.
 */
export function flaggedSentences(
  markdown: string,
  flags: { claims: VerifiedClaim[]; factCheck: FactCheckFinding[] | null; unattributedBenchmarks: string[] },
): string[] {
  const body = markdown.split(/^##\s+(?:Sources|References)\b/im)[0] ?? markdown
  const lines = body.split('\n').filter((line) => line.trim() && !/^\s*(?:#|\|)/.test(line))
  // The lines a flagged block (claim unit or benchmark paragraph) came from.
  const linesOf = (blockText: string) => {
    const head = blockText.slice(0, 40)
    return lines.filter((line) => visible(line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')).startsWith(head) || visible(line).includes(head))
  }
  const sentences = (line: string) => sentencesOf(line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')).map((x) => x.trim()).filter(Boolean)
  const out = new Set<string>()
  for (const claim of flags.claims) {
    if (claim.verdict !== 'not_found' && claim.verdict !== 'unsourced') continue
    for (const line of linesOf(claim.text))
      for (const sentence of sentences(line))
        if (claim.missing.some((fig) => visible(sentence).replace(/,/g, '').includes(fig))) out.add(sentence)
  }
  for (const f of flags.factCheck ?? []) {
    if (f.verdict === 'supported') continue
    for (const line of lines) for (const sentence of sentences(line)) if (madeInArticle(f.claim, visible(sentence))) out.add(sentence)
  }
  for (const b of flags.unattributedBenchmarks)
    for (const line of linesOf(b)) for (const sentence of sentences(line)) if (BENCHMARK_PHRASE.test(visible(sentence))) out.add(sentence)
  return [...out]
}

/**
 * Remove the given sentences if the article stays complete: every H2 keeps some text and at
 * least 70% of the words remain. Null when removing them would gut the article.
 */
export function removeSentences(markdown: string, sentences: string[]): string | null {
  if (!sentences.length) return null
  let text = markdown
  for (const s of sentences) text = text.split(s).join('')
  text = tidy(text)
  if (wordCount(text) < wordCount(markdown) * 0.7) return null
  const sections = text.split(/^##\s+/m).slice(1)
  const emptySection = sections.some((sec) => {
    const [, ...rest] = sec.split('\n')
    return !rest.join('\n').replace(/^#{3,6}\s.*$/gm, '').trim()
  })
  return emptySection ? null : text
}

/** Research facts that speak to a flagged claim: same cited source first, else closest wording. */
export function evidenceFor(text: string, urls: string[], sheet: FactSheet | null): string[] {
  if (!sheet) return []
  const canon = (u: string) => u.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()
  const cited = new Set(urls.map(canon))
  const fromSource = sheet.facts.filter((f) => cited.has(canon(f.source)))
  const pool = fromSource.length ? fromSource : sheet.facts.filter((f) => madeInArticle(f.claim, text) || madeInArticle(text.slice(0, 160), f.claim))
  return pool
    .slice(0, 3)
    .map((f) => `${f.claim}${f.evidence ? ` (quote: "${f.evidence.slice(0, 200)}")` : ''} — ${f.source}`)
}
