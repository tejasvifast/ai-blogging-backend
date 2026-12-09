import { logger } from '../../../config/logger'
import { ServiceUnavailableError } from '../../../utils/errors'
import { extractJson } from '../../../utils/json'
import { generate } from '../../ai/providers'
import type { AIProviderName, TokenUsage } from '../../ai/providers/types'
import { normaliseTopics, type ResearchJson, type ResearchedTopic } from './types'

/**
 * Parse the model's ideas JSON. Long replies occasionally contain a stray
 * unescaped quote, so on failure we ask the model (no tools, cheap) to re-emit
 * the same data as strict JSON before giving up.
 */
export async function parseTopicsJson(
  text: string,
  provider?: AIProviderName,
): Promise<{ topics: ResearchedTopic[]; repairUsage?: TokenUsage; repairModel?: string }> {
  try {
    return { topics: normaliseTopics(extractJson<ResearchJson>(text)) }
  } catch (err) {
    logger.warn('research JSON unparseable — attempting repair', { error: String(err) })
  }

  try {
    const res = await generate({
      provider,
      system: 'You repair malformed JSON. Respond with valid JSON only — no prose, no code fences.',
      messages: [
        {
          role: 'user',
          content: `Re-emit the blog ideas below as strictly valid JSON in the shape {"topics":[{"title","angle","whyTrending","sources":[{"title","url"}]}]}. Keep the content; escape any quotes inside strings.\n\n${text.slice(0, 30_000)}`,
        },
      ],
      maxTokens: Math.min(16_000, Math.ceil(text.length / 2.5) + 500),
    })
    return {
      topics: normaliseTopics(extractJson<ResearchJson>(res.text)),
      repairUsage: res.usage,
      repairModel: res.model,
    }
  } catch (err) {
    logger.warn('research JSON repair failed', { error: String(err) })
    throw new ServiceUnavailableError('Research returned an unusable response — try again')
  }
}
