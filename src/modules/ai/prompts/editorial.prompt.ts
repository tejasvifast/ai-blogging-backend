import type { ChatMessage } from '../providers/types'

export const EDITORIAL_SYSTEM =
  'You are a strict technology editor checking an article before publication. Judge only what is on the page. Respond with JSON only.'

/**
 * Editorial checklist (docs/content-rules.md §11, TECHSAHI_QUALITY_STANDARDS.md §2) scored 1–5, plus claims the
 * research fact sheet doesn't support. The article is truncated for cost.
 */
export function editorialPrompt(args: {
  topic: string
  article: string
  factSheet: string | null
}): ChatMessage[] {
  return [
    {
      role: 'user',
      content: `Topic: "${args.topic}"

${args.factSheet ?? 'NO RESEARCH FACT SHEET WAS AVAILABLE — treat every specific figure, date, spec or event as unsupported.'}

ARTICLE:
"""
${args.article.slice(0, 14_000)}
"""

Score each from 1 (poor) to 5 (excellent):
- originality: real explanation/analysis beyond a generic summary
- accuracy: specific claims match the fact sheet; nothing looks invented
- searchIntent: answers what a reader searching this topic wants
- readability: clear, natural, not repetitive or padded
- transparency: sources linked near claims; uncertainty and limits stated; no fake testing or experience
- practicalValue: gives the reader something to act on — a worked example, a correct command or code snippet, a decision checklist, or a "when NOT to use" list (1 = none)

List every specific claim (number, date, spec, product detail, event, quote) that the fact sheet does NOT support in "unsupportedClaims" (short quotes). List open questions in "uncertainties".

Return ONLY:
{"originality":n,"accuracy":n,"searchIntent":n,"readability":n,"transparency":n,"practicalValue":n,"unsupportedClaims":["..."],"uncertainties":["..."],"primaryKeyword":"...","secondaryKeywords":["..."]}`,
    },
  ]
}
