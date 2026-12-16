import type { ChatMessage } from '../providers/types'

export const FACTCHECK_SYSTEM =
  'You are an independent fact checker. You did not write this article and you are not trying to defend it. Judge each claim only against the evidence given. Respond with JSON only.'

/**
 * Separate fact-check pass after writing (TECHSAHI_QUALITY_STANDARDS.md §2). The model
 * sees each claim next to the research evidence for its source. Its findings are
 * advisory: they can hold an article back, never mark a claim verified.
 */
export function factCheckPrompt(args: {
  topic: string
  claims: Array<{ text: string; urls: string[] }>
  evidence: string
}): ChatMessage[] {
  const list = args.claims.map((c, i) => `${i + 1}. ${c.text}${c.urls.length ? `  [cites: ${c.urls.join(', ')}]` : ''}`)
  return [
    {
      role: 'user',
      content: `Article topic: "${args.topic}"

RESEARCH EVIDENCE (facts with the sources they came from, and verbatim quotes where available):
${args.evidence}

CLAIMS FROM THE ARTICLE:
${list.join('\n')}

For each claim decide:
- "supported": the evidence states it (same number/date/spec/version, same meaning)
- "overstated": the evidence supports a weaker or narrower claim (e.g. vendor benchmark presented as general fact, "up to" dropped, a prediction stated as fact, one study generalised)
- "unsupported": the evidence doesn't contain it, or contradicts it

Return ONLY:
{"findings":[{"claim":"<the claim text, shortened>","verdict":"supported"|"overstated"|"unsupported","why":"<one short sentence>"}]}`,
    },
  ]
}
