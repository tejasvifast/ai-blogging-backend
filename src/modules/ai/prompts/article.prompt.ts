import type { ChatMessage } from '../providers/types'
import type { OutlineSection } from './outline.prompt'

/**
 * Prompt to write one H2 section (~150-200 words) in the article's voice.
 * The full outline is passed as context so sections don't repeat each other.
 */
export function sectionPrompt(args: {
  topic: string
  h1: string
  section: OutlineSection
  allH2s: string[]
  /** Existing TechSahi posts this section may link to (internal links). */
  related?: Array<{ title: string; slug: string }>
}): ChatMessage[] {
  const { topic, h1, section, allH2s, related = [] } = args
  return [
    {
      role: 'user',
      content: `Article topic: "${topic}"
Article title: "${h1}"
Full section list (for context — do NOT rewrite the others): ${allH2s.join(' | ')}

Write the section for this heading only:
## ${section.h2}
${section.h3s.length ? `Cover these sub-points as H3 subsections:\n${section.h3s.map((h) => `### ${h}`).join('\n')}` : ''}

Rules:
- 150-200 words (up to 250 only if there are H3s). Shorter is better when nothing is lost.
- Return Markdown starting with the "## ${section.h2}" heading, using the H3s above.
- First sentence makes the section's main point. Then back it up with specifics.
- Use a list or table if you're comparing items, listing specs or giving steps.
- Don't repeat what other sections cover, don't end with a summary sentence, and don't write an intro or conclusion for the whole article.${
        related.length
          ? `
- If one of these existing articles on our site is genuinely relevant to this section, link it once with natural anchor text, like [best budget laptops](/blog/slug). At most one such link, only slugs from this list, and skip it if none fit:
${related.map((r) => `  • ${r.title} → /blog/${r.slug}`).join('\n')}`
          : ''
      }`,
    },
  ]
}

/** Prompt for the article intro (direct answer first, ~40-60 words, no heading). */
export function introPrompt(topic: string, h1: string): ChatMessage[] {
  return [
    {
      role: 'user',
      content: `Write the opening for an article titled "${h1}" about "${topic}".
- 40-60 words, no heading, 1-2 short paragraphs.
- The first sentence gives the reader the direct answer or key takeaway.
- Then say in one sentence what the article covers. No anecdotes, no rhetorical questions.
- Return Markdown (plain paragraphs).`,
    },
  ]
}
