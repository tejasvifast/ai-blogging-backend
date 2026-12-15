import { dateContext } from '../../ai/prompts/system'

export interface TopicSource {
  title?: string
  url: string
}

/** One researched blog idea — becomes a CampaignItem. */
export interface ResearchedTopic {
  title: string
  angle: string
  whyTrending?: string
  sources: TopicSource[]
}

export interface ResearchRequest {
  seedTopic: string
  count: number
  /** ISO 3166-1 alpha-2 country, e.g. "IN". */
  geo: string
  /** Titles to avoid (existing posts + ideas already in the campaign). */
  exclude: string[]
  /** What already works with US/UK readers (formatAudienceForPrompt), if known. */
  audience?: string
}

export interface ResearchResult {
  topics: ResearchedTopic[]
  /** Cost/usage info stored on TopicCampaign.researchMeta. */
  meta: Record<string, unknown>
}

/** JSON shape both research modes ask the model to return. */
export interface ResearchJson {
  topics: Array<{
    title?: unknown
    angle?: unknown
    whyTrending?: unknown
    sources?: unknown
  }>
}

/** Validate + normalise the model's JSON into ResearchedTopic[]. */
export function normaliseTopics(json: ResearchJson): ResearchedTopic[] {
  if (!json || !Array.isArray(json.topics)) return []
  const out: ResearchedTopic[] = []
  for (const t of json.topics) {
    const title = typeof t.title === 'string' ? t.title.trim() : ''
    const angle = typeof t.angle === 'string' ? t.angle.trim() : ''
    if (title.length < 5 || angle.length < 5) continue
    const sources: TopicSource[] = Array.isArray(t.sources)
      ? t.sources
          .map((s): TopicSource | null => {
            if (typeof s === 'string' && /^https?:\/\//.test(s)) return { url: s }
            if (s && typeof s === 'object' && typeof (s as TopicSource).url === 'string') {
              const src = s as TopicSource
              if (!/^https?:\/\//.test(src.url)) return null
              return typeof src.title === 'string' ? { title: src.title, url: src.url } : { url: src.url }
            }
            return null
          })
          .filter((s): s is TopicSource => s !== null)
          .slice(0, 4)
      : []
    out.push({
      title: title.slice(0, 200),
      angle: angle.slice(0, 2000),
      ...(typeof t.whyTrending === 'string' && t.whyTrending.trim()
        ? { whyTrending: t.whyTrending.trim().slice(0, 1000) }
        : {}),
      sources,
    })
  }
  return out
}

/** Shared instructions for turning signals into blog ideas. */
export function ideaInstructions(req: ResearchRequest): string {
  const avoid = req.exclude.slice(0, 80)
  return `${dateContext()}

Propose exactly ${req.count} distinct blog post ideas. The blog's priority readers are in the United States and the United Kingdom (they're worth the most to us); the campaign country is ${req.geo}.

Rules:
- At least 70% of ideas must be written for US/UK readers: topics, products, prices ($/£) and services that matter there. The rest may be global or for ${req.geo}.
- Every idea must be a clearly different angle — no two posts about the same thing.
- Titles: specific, curiosity-driven, under 70 characters, varied formats (how-to, list, opinion, explainer, comparison, news analysis).
- "angle": 1–2 sentences on what the article covers and why a reader would click.
- "whyTrending": one sentence on the signal that makes this timely.
${req.audience ? `\n${req.audience}\n\n` : ''}${avoid.length ? `- Do NOT repeat or closely paraphrase any of these existing titles:\n${avoid.map((t) => `  • ${t}`).join('\n')}\n` : ''}
Finish with ONLY this JSON (no prose after it). Escape any double quotes inside strings:
{"topics":[{"title":"string","angle":"string","whyTrending":"string","sources":[{"title":"string","url":"https://..."}]}]}`
}
