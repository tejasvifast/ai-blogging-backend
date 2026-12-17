import { env } from '../../../config/env'
import { logger } from '../../../config/logger'
import { ServiceUnavailableError } from '../../../utils/errors'
import type { AIProvider, GenerateParams, GenerateResult } from './types'

/**
 * Local open-weight model served by Ollama on the same server (₹0 per article).
 * Uses Ollama's native /api/chat so "thinking" can be switched off (much faster on CPU)
 * and generation speed is reported. The endpoint is bound to 127.0.0.1 — never public.
 * Changing model = changing LOCAL_AI_MODEL (e.g. `ollama pull <tag>` first).
 */
interface OllamaChatResponse {
  model: string
  message?: { content?: string }
  prompt_eval_count?: number
  eval_count?: number
  eval_duration?: number
  total_duration?: number
  error?: string
}

/** Last call's speed, for GenerationLog metrics (tokens/s on this CPU). */
export const localStats = { lastTokensPerSecond: 0, lastSeconds: 0 }

class LocalProvider implements AIProvider {
  readonly name = 'local' as const
  get defaultModel(): string {
    return env.LOCAL_AI_MODEL
  }

  isConfigured(): boolean {
    return Boolean(env.LOCAL_AI_URL && env.LOCAL_AI_MODEL)
  }

  async generate(params: GenerateParams): Promise<GenerateResult> {
    const model = params.model ?? this.defaultModel
    const messages = [
      ...(params.system ? [{ role: 'system', content: params.system }] : []),
      ...params.messages.map((m) => ({ role: m.role, content: m.content })),
    ]
    let res: Response
    try {
      res = await fetch(`${env.LOCAL_AI_URL.replace(/\/$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          think: false,
          options: {
            num_ctx: env.LOCAL_AI_CTX,
            num_predict: params.maxTokens ?? 2048,
            ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
          },
        }),
        // CPU inference is slow; one long section can take many minutes.
        signal: AbortSignal.timeout(env.LOCAL_AI_TIMEOUT_MS),
      })
    } catch (err) {
      throw new ServiceUnavailableError(`Local model unreachable at ${env.LOCAL_AI_URL}: ${String(err)}`)
    }
    const data = (await res.json().catch(() => ({}))) as OllamaChatResponse
    if (!res.ok || data.error) {
      throw new ServiceUnavailableError(`Local model error (${res.status}): ${data.error ?? 'unknown'}`)
    }
    const promptTokens = data.prompt_eval_count ?? 0
    const completionTokens = data.eval_count ?? 0
    localStats.lastSeconds = (data.total_duration ?? 0) / 1e9
    localStats.lastTokensPerSecond = data.eval_duration ? completionTokens / (data.eval_duration / 1e9) : 0
    logger.debug('local model call', { model, completionTokens, tokensPerSecond: localStats.lastTokensPerSecond })
    return {
      // Some models still wrap reasoning in <think> tags; never let it into an article.
      text: (data.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim(),
      provider: this.name,
      model: data.model ?? model,
      usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens },
    }
  }
}

export const localProvider = new LocalProvider()
