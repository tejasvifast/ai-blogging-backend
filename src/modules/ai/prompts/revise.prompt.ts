import type { ChatMessage } from '../providers/types'

/**
 * One automatic revision after a NEEDS_REVISION review (TECHSAHI_QUALITY_STANDARDS.md §2):
 * fix or remove the claims the review flagged, change nothing else. Runs with the article's
 * system prompt, so the writer has the research fact sheet. The result is reviewed again and
 * only kept if it reviews at least as well.
 */
export function revisePrompt(article: string, problems: string[]): ChatMessage[] {
  return [
    {
      role: 'user',
      content: `An editor checked the article below against its sources and found these problems:
${problems.join('\n')}

Revise the article to fix ONLY these problems:
- If the research fact sheet supports a corrected version, rewrite the sentence to say exactly what the fact sheet says, and link that source inline.
- Otherwise delete the claim (or the whole sentence) and keep the paragraph readable.
- A company's figures about its own product must be attributed in the sentence ("Google says…").
- Performance figures need who measured them and how, as the fact sheet states; if it doesn't, remove the figure.
Do not add new facts, numbers, links, sections or headings. Keep every heading and everything else exactly as it is.
Return the complete revised article in Markdown and nothing else.

ARTICLE:
${article}`,
    },
  ]
}
