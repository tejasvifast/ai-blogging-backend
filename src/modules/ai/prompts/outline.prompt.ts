import type { ChatMessage } from '../providers/types'
import type { ArticleType } from '../research'

export const OUTLINE_SYSTEM =
  'You are an SEO content strategist. You produce tight, logical article outlines that rank and read well. Respond with JSON only — no prose, no code fences.'

export interface OutlineSection {
  h2: string
  h3s: string[]
}

export interface ArticleOutline {
  h1: string
  sections: OutlineSection[]
  faqs: string[] // FAQ questions
}

/** Instructs the model to return an outline matching {@link ArticleOutline}. */
/** H2 count per article type — structure follows the topic, not one template. */
export const SECTIONS_BY_TYPE: Record<ArticleType, string> = {
  news: '2 to 3',
  explainer: '3 to 5',
  tutorial: '4 to 6',
  comparison: '4 to 6',
}

export function outlinePrompt(
  topic: string,
  angle?: string,
  research?: { articleType: ArticleType; factSheet: string },
): ChatMessage[] {
  const type = research?.articleType ?? 'explainer'
  return [
    {
      role: 'user',
      content: `Create a tight article outline for the topic: "${topic}".${
        angle ? `\nAngle to cover (build the whole outline around it): ${angle}` : ''
      }
Article type: ${type}.
${research ? `\n${research.factSheet}\n` : ''}
Requirements:
- H1: specific, accurate and benefit-driven, under 60 characters. No clickbait or promises the article can't keep.
- ${SECTIONS_BY_TYPE[type]} H2 sections in a logical order that fully answers what the reader searched for. No "Introduction" section. The last H2 is a short conclusion, verdict or next step (e.g. "Which one should you buy?", "What to do next").
- Plan sections around what the research supports, including limitations, trade-offs and common misconceptions where relevant. No section may need facts the research doesn't contain — no "real-world examples", "case study" or "how companies use it" sections unless the research documents them.
- H3s only where a section genuinely has distinct parts (0 to 2 per H2; use [] otherwise). For a "best X" topic, use one H3 per product, at most 5 products, and only products the research shows are real and current.
- Product/buying guides: start with a quick comparison ("At a glance") section with approximate India prices and where each is sold, and include a short "How we chose" note (research-based, no hands-on testing).
- Plan at least one practical element: a worked example, a checklist, commands/code, or a "when not to use" list.
- News: the last H2 is "What it means for you" — concrete reader actions the research supports: who it affects, availability and price (India first, or say it isn't confirmed for India), what to do or watch for now.
- No two sections may cover the same ground.
- No sections that need live data you don't have (today's deals, discounts, stock, exact current prices).
- FAQ only if genuinely useful: 0 to 3 questions real readers ask that the sections don't already answer (use [] otherwise).

Return ONLY this JSON shape:
{
  "h1": "string",
  "sections": [{ "h2": "string", "h3s": ["string", "string"] }],
  "faqs": ["string", "string"]
}`,
    },
  ]
}
