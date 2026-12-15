import type { ChatMessage } from '../providers/types'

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
export function outlinePrompt(topic: string, angle?: string): ChatMessage[] {
  return [
    {
      role: 'user',
      content: `Create a tight article outline for the topic: "${topic}".${
        angle ? `\nAngle to cover (build the whole outline around it): ${angle}` : ''
      }

Requirements:
- H1: specific and benefit-driven, under 60 characters.
- 3 to 4 H2 sections in a logical order that fully answers what the reader searched for. No "Introduction" or "Conclusion" sections; the last H2 is a short verdict or next step (e.g. "Which one should you buy?").
- H3s only where a section genuinely has distinct parts (0 to 2 per H2; use [] otherwise). For a "best X" topic, use one H3 per product, at most 5 products.
- No two sections may cover the same ground.
- No sections that need live data you don't have (today's deals, discounts, stock, exact current prices).
- 2 to 3 FAQ questions real readers ask that the sections don't already answer.

Return ONLY this JSON shape:
{
  "h1": "string",
  "sections": [{ "h2": "string", "h3s": ["string", "string"] }],
  "faqs": ["string", "string"]
}`,
    },
  ]
}
