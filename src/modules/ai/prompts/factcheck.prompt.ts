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
  now?: Date
}): ChatMessage[] {
  const list = args.claims.map((c, i) => `${i + 1}. ${c.text}${c.urls.length ? `  [cites: ${c.urls.join(', ')}]` : ''}`)
  // Without today's date the model treats anything after its training cutoff as "in the future"
  // and marks correctly sourced 2025–2027 events unsupported.
  const today = (args.now ?? new Date()).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
  return [
    {
      role: 'user',
      content: `Today's date is ${today}. Dates up to today are in the past, even if they are later than what you know. Never judge a claim by whether its date seems to be in the future — judge it only against the evidence.

Article topic: "${args.topic}"

RESEARCH EVIDENCE (facts with the sources they came from, and verbatim quotes where available):
${args.evidence}

CLAIMS FROM THE ARTICLE:
${list.join('\n')}

For each claim decide:
- "supported": the evidence states it (same number/date/spec/version, same meaning). A claim the article attributes to its source ("Google says…", "according to Samsung…") is supported when the evidence shows that source said it — the attribution already marks it as the source's claim, not an independent fact.
- "overstated": the article says more than the evidence: a vendor figure presented as an independent fact (no attribution), "up to" or a condition dropped, a plan or prediction stated as done, one study generalised, certainty added
- "unsupported": the evidence doesn't contain it, or contradicts it
Advice, recommendations and explanations that state no number, date or specific fact are "supported" unless they contradict the evidence.

Return ONLY:
{"findings":[{"claim":"<the claim text, shortened>","verdict":"supported"|"overstated"|"unsupported","why":"<one short sentence>"}]}`,
    },
  ]
}
