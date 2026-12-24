/** `local` = open-weight model on this server via Ollama (no per-token cost). */
export type AIProviderName = 'anthropic' | 'openai' | 'local'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface GenerateParams {
  system?: string | undefined
  messages: ChatMessage[]
  /** Provider-specific model id. Falls back to the provider default. */
  model?: string | undefined
  maxTokens?: number | undefined
  /** Only forwarded by the OpenAI provider (Anthropic API 2026-10-21 rejects it). */
  temperature?: number | undefined
  /** Local model only: context window for this call (default LOCAL_AI_CTX). */
  contextTokens?: number | undefined
  /** Local model only: JSON schema the reply must follow (Ollama structured outputs). */
  jsonSchema?: Record<string, unknown> | undefined
  /** Local model only: fixed sampling seed, so a check gives the same verdict every time. */
  seed?: number | undefined
}

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface GenerateResult {
  text: string
  provider: AIProviderName
  model: string
  usage: TokenUsage
}

export interface AIProvider {
  readonly name: AIProviderName
  /** Default model when the caller doesn't specify one. */
  readonly defaultModel: string
  /** True when the provider has an API key configured. */
  isConfigured(): boolean
  generate(params: GenerateParams): Promise<GenerateResult>
}
