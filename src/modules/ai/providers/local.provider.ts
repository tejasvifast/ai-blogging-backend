import { request } from 'node:http'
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

/** POST JSON to the local endpoint with one overall timeout (no per-phase 5-minute limits). */
function postJson(url: string, body: string, timeoutMs: number): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => (text += chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
      res.on('error', reject)
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timed out after ${Math.round(timeoutMs / 60000)} min`)))
    req.on('error', reject)
    req.end(body)
  })
}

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
    // node:http, not fetch: fetch (undici) gives up after 5 minutes without response headers,
    // and a non-streaming local generation sends nothing until it's done.
    const body = JSON.stringify({
      model,
      messages,
      stream: false,
      think: false,
      options: {
        num_ctx: env.LOCAL_AI_CTX,
        num_predict: params.maxTokens ?? 2048,
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
      },
    })
    let status = 0
    let data: OllamaChatResponse
    try {
      const out = await postJson(`${env.LOCAL_AI_URL.replace(/\/$/, '')}/api/chat`, body, env.LOCAL_AI_TIMEOUT_MS)
      status = out.status
      data = JSON.parse(out.text || '{}') as OllamaChatResponse
    } catch (err) {
      throw new ServiceUnavailableError(`Local model unreachable at ${env.LOCAL_AI_URL}: ${String(err)}`)
    }
    if (status >= 400 || data.error) {
      throw new ServiceUnavailableError(`Local model error (${status}): ${data.error ?? 'unknown'}`)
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
