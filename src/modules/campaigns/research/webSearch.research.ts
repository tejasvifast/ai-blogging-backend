import Anthropic from '@anthropic-ai/sdk'
import { env } from '../../../config/env'
import { logger } from '../../../config/logger'
import { ServiceUnavailableError } from '../../../utils/errors'
import { estimateCost } from '../../ai/cost'
import { parseTopicsJson } from './parse'
import {
  ideaInstructions,
  type ResearchRequest,
  type ResearchResult,
  type TopicSource,
} from './types'

/** Anthropic bills server-side web search per request ($10 / 1,000). */
const WEB_SEARCH_COST_USD = 0.01
const MAX_SEARCHES = 5
/** pause_turn continuations before we give up on a long-running turn. */
const MAX_CONTINUATIONS = 3

let client: Anthropic | null = null
function getClient(): Anthropic {
  if (!env.ANTHROPIC_API_KEY) {
    throw new ServiceUnavailableError('Web search research needs ANTHROPIC_API_KEY')
  }
  client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY })
  return client
}

/**
 * Research mode 1 — Claude with the server-side web search tool. Claude looks
 * at news, forums and search trends for the seed topic, then proposes ideas.
 * Always uses Anthropic (OpenAI isn't wired for search).
 */
export async function researchWithWebSearch(req: ResearchRequest): Promise<ResearchResult> {
  const anthropic = getClient()
  const model = env.DEFAULT_AI_MODEL
  const prompt = `Research what people are searching for, reading and discussing about "${req.seedTopic}" RIGHT NOW (roughly the last 30 days). Use web search: recent news, Reddit/forum threads, YouTube/X chatter, "people also ask" style questions, product launches, controversies and seasonal hooks — focusing on ${req.geo} where relevant.

Then: ${ideaInstructions(req)}

Cite the pages you found in each idea's "sources" (real URLs from your searches).`

  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: prompt }]
  const maxTokens = Math.min(16_000, 800 + req.count * 180)

  let inputTokens = 0
  let outputTokens = 0
  let searches = 0
  let text = ''
  const citedUrls: TopicSource[] = []

  for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
    const res = await anthropic.messages.create({
      model,
      max_tokens: maxTokens,
      messages,
      tools: [
        {
          type: 'web_search_20250305',
          name: 'web_search',
          max_uses: MAX_SEARCHES,
          user_location: { type: 'approximate', country: req.geo },
        },
      ],
    })

    inputTokens += res.usage.input_tokens
    outputTokens += res.usage.output_tokens
    searches += res.usage.server_tool_use?.web_search_requests ?? 0

    for (const block of res.content) {
      if (block.type === 'text') text += block.text
      if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
        for (const r of block.content) citedUrls.push({ title: r.title, url: r.url })
      }
    }

    // A long search turn can pause; send the partial turn back to resume it.
    if (res.stop_reason !== 'pause_turn') break
    messages.push({ role: 'assistant', content: res.content })
  }

  // Repair (if needed) runs on Anthropic too, since that's the key we know exists.
  const parsed = await parseTopicsJson(text, 'anthropic')
  const topics = parsed.topics
  if (parsed.repairUsage) logger.info('web search JSON repaired', { model: parsed.repairModel })

  // Ideas without their own citations fall back to pages the search turned up.
  const fallback = citedUrls.slice(0, 2)
  for (const t of topics) if (t.sources.length === 0) t.sources = fallback

  const tokenCost = estimateCost(model, {
    promptTokens: inputTokens,
    completionTokens: outputTokens,
    totalTokens: inputTokens + outputTokens,
  })
  const repairCost =
    parsed.repairUsage && parsed.repairModel ? (estimateCost(parsed.repairModel, parsed.repairUsage) ?? 0) : 0
  return {
    topics,
    meta: {
      mode: 'WEB_SEARCH',
      model,
      searches,
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      cost: (tokenCost ?? 0) + repairCost + searches * WEB_SEARCH_COST_USD,
    },
  }
}
