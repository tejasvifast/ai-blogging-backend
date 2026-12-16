import Anthropic from '@anthropic-ai/sdk'
import { env } from '../../../config/env'
import { ServiceUnavailableError } from '../../../utils/errors'
import type { AIProvider, GenerateParams, GenerateResult } from './types'

/**
 * Anthropic Claude provider. Default model is Claude Haiku (cheap/fast), set via
 * DEFAULT_AI_MODEL. Callers pass a bigger model (e.g. claude-sonnet-5) per-call
 * for higher-quality main content.
 */
/** Models that accept `fallbacks: "default"` (Claude API). */
const FALLBACK_MODELS = /claude-(sonnet-5-5|opus-5|fable-5-1)/

class AnthropicProvider implements AIProvider {
  readonly name = 'anthropic' as const
  readonly defaultModel = env.DEFAULT_AI_MODEL

  private client: Anthropic | null = null

  isConfigured(): boolean {
    return Boolean(env.ANTHROPIC_API_KEY)
  }

  private getClient(): Anthropic {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableError('Anthropic provider is not configured (missing ANTHROPIC_API_KEY)')
    }
    if (!this.client) {
      this.client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY })
    }
    return this.client
  }

  async generate(params: GenerateParams): Promise<GenerateResult> {
    const client = this.getClient()
    const model = params.model ?? this.defaultModel
    const maxTokens = params.maxTokens ?? 4096

    const request = {
      model,
      max_tokens: maxTokens,
      ...(params.system ? { system: params.system } : {}),
      // API version 2026-10-21 (SDK ≥1.x) rejects `temperature`, so it's
      // deliberately not forwarded; only the OpenAI provider uses it.
      messages: params.messages.map((m) => ({ role: m.role, content: m.content })),
    }
    // Current-generation models: a safety-classifier decline is retried on a fallback
    // model inside the same call (server-side fallbacks, beta).
    const message = FALLBACK_MODELS.test(model)
      ? await client.beta.messages.create({
          ...request,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
        })
      : await client.messages.create(request)
    if (message.stop_reason === 'refusal') {
      throw new ServiceUnavailableError(`${model} declined the request (refusal)`)
    }

    // content is a discriminated union — collect only text blocks.
    const text = message.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('')

    return {
      text,
      provider: this.name,
      model: message.model,
      usage: {
        promptTokens: message.usage.input_tokens,
        completionTokens: message.usage.output_tokens,
        totalTokens: message.usage.input_tokens + message.usage.output_tokens,
      },
    }
  }
}

export const anthropicProvider = new AnthropicProvider()
