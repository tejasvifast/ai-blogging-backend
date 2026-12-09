import googleTrends from 'google-trends-api'
import { logger } from '../../../config/logger'
import { ServiceUnavailableError } from '../../../utils/errors'
import { generate } from '../../ai/providers'
import type { AIProviderName } from '../../ai/providers/types'
import { estimateCost } from '../../ai/cost'
import { parseTopicsJson } from './parse'
import {
  ideaInstructions,
  type ResearchRequest,
  type ResearchResult,
} from './types'

interface RankedKeyword {
  query?: string
  topic?: { title?: string; type?: string }
  formattedValue?: string
}
interface RelatedResponse {
  default?: { rankedList?: Array<{ rankedKeyword?: RankedKeyword[] }> }
}

const TRENDS_UNAVAILABLE =
  'Google Trends is unavailable right now (blocked or rate-limited) — try Web search mode'

/** Google returns HTML instead of JSON when it blocks a request. */
function parseRelated(raw: string): RelatedResponse {
  try {
    return JSON.parse(raw) as RelatedResponse
  } catch {
    throw new ServiceUnavailableError(TRENDS_UNAVAILABLE)
  }
}

/** rankedList[0] = top, rankedList[1] = rising (the "viral" signal). */
function signals(res: RelatedResponse, pick: (k: RankedKeyword) => string | undefined): string[] {
  const lists = res.default?.rankedList ?? []
  const rising = (lists[1]?.rankedKeyword ?? []).map((k) => {
    const label = pick(k)
    return label ? `${label} (rising ${k.formattedValue ?? ''})`.trim() : undefined
  })
  const top = (lists[0]?.rankedKeyword ?? []).map(pick)
  return [...rising, ...top].filter((s): s is string => Boolean(s)).slice(0, 40)
}

/**
 * Research mode 2 — free Google Trends related/rising queries for the seed
 * topic, turned into blog ideas by the configured AI provider.
 */
export async function researchWithGoogleTrends(
  req: ResearchRequest,
  provider?: AIProviderName,
): Promise<ResearchResult> {
  const startTime = new Date(Date.now() - 30 * 24 * 3600 * 1000)
  const opts = { keyword: req.seedTopic, geo: req.geo, startTime }

  let queries: string[]
  let topicsSignal: string[]
  try {
    const [q, t] = await Promise.all([
      googleTrends.relatedQueries(opts),
      googleTrends.relatedTopics(opts),
    ])
    queries = signals(parseRelated(q), (k) => k.query)
    topicsSignal = signals(parseRelated(t), (k) => k.topic?.title)
  } catch (err) {
    if (err instanceof ServiceUnavailableError) throw err
    logger.warn('google trends request failed', { error: String(err) })
    throw new ServiceUnavailableError(TRENDS_UNAVAILABLE)
  }

  if (queries.length === 0 && topicsSignal.length === 0) {
    throw new ServiceUnavailableError(
      'Google Trends has no data for this topic — try a broader topic or Web search mode',
    )
  }

  const exploreUrl = `https://trends.google.com/trends/explore?date=today%201-m&geo=${encodeURIComponent(
    req.geo,
  )}&q=${encodeURIComponent(req.seedTopic)}`

  const res = await generate({
    provider,
    system:
      'You are an SEO content strategist who turns search-trend data into blog ideas. Respond with JSON only — no prose, no code fences.',
    messages: [
      {
        role: 'user',
        content: `Seed topic: "${req.seedTopic}" — Google Trends data for ${req.geo}, last 30 days.

Related search queries (rising first):
${queries.map((s) => `- ${s}`).join('\n') || '- (none)'}

Related topics (rising first):
${topicsSignal.map((s) => `- ${s}`).join('\n') || '- (none)'}

Base the ideas on these real search signals, prioritising rising ones. ${ideaInstructions(req)}
For "sources" use [{"title":"Google Trends","url":"${exploreUrl}"}].`,
      },
    ],
    maxTokens: Math.min(16_000, 800 + req.count * 180),
    temperature: 0.8,
  })

  const parsed = await parseTopicsJson(res.text, provider)
  const topics = parsed.topics
  for (const t of topics) {
    if (t.sources.length === 0) t.sources = [{ title: 'Google Trends', url: exploreUrl }]
  }

  return {
    topics,
    meta: {
      mode: 'GOOGLE_TRENDS',
      model: res.model,
      provider: res.provider,
      signals: { queries: queries.length, topics: topicsSignal.length },
      promptTokens: res.usage.promptTokens,
      completionTokens: res.usage.completionTokens,
      cost:
        (estimateCost(res.model, res.usage) ?? 0) +
        (parsed.repairUsage && parsed.repairModel
          ? (estimateCost(parsed.repairModel, parsed.repairUsage) ?? 0)
          : 0),
    },
  }
}
