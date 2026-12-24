import type { ChatMessage } from '../providers/types'

/**
 * Automatic revision after a NEEDS_REVISION review (TECHSAHI_QUALITY_STANDARDS.md §2): fix or
 * remove the claims the review flagged, change nothing else. Runs with the article's system
 * prompt, so the writer has the research fact sheet; each problem comes with the evidence for
 * it. The writer returns exact find → replace edits (patch mode), never a rewritten article.
 */
export function revisePrompt(article: string, problems: string[]): ChatMessage[] {
  return [
    {
      role: 'user',
      content: `An editor checked the article below against its sources and found these problems (with the evidence the research has for each):
${problems.join('\n')}

Fix ONLY these problems:
- If the evidence supports a corrected version, rewrite the sentence to say exactly what the evidence says, and keep or add its source link from the fact sheet.
- If a figure is not in the evidence, remove the figure (or the sentence) and keep the paragraph readable.
- A company's figures about its own product must be attributed in the same sentence ("Google says…").
- Performance figures need who measured them and how, as the evidence states; if it doesn't, remove the figure.
Do not add new facts, numbers, links, sections or headings. Change nothing else.

Reply with ONLY JSON — a list of edits, each replacing one exact sentence or paragraph:
{"edits":[{"find":"<text copied exactly, character for character, from the article>","replace":"<the corrected text, or \\"\\" to delete it>"}]}

ARTICLE:
${article}`,
    },
  ]
}
