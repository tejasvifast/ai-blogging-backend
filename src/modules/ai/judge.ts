import { logger } from '../../config/logger'

/**
 * Settings for every judging call on the local model (fact check, editorial checklist,
 * cross-check): no sampling randomness, so the same article gets the same verdict on every
 * review — a revision is then compared against real changes, not noise.
 */
export const JUDGE = { temperature: 0, seed: 20261224 } as const

/**
 * Run a judging call; when it fails (timeout, transport, unusable reply) try once more with
 * another seed before giving up. `run` throws for an unusable reply.
 */
export async function judgeWithRetry<T>(label: string, run: (seed: number) => Promise<T>): Promise<T> {
  try {
    return await run(JUDGE.seed)
  } catch (err) {
    logger.warn(`${label} failed — retrying once`, { error: String(err).slice(0, 300) })
    return run(JUDGE.seed + 1)
  }
}

/** JSON schemas for the judging replies (Ollama structured outputs keep them valid). */
export const FACTCHECK_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          claim: { type: 'string' },
          verdict: { type: 'string', enum: ['supported', 'overstated', 'unsupported'] },
          why: { type: 'string' },
        },
        required: ['claim', 'verdict', 'why'],
      },
    },
  },
  required: ['findings'],
} as const

const score = { type: 'integer', minimum: 1, maximum: 5 } as const
const strings = { type: 'array', items: { type: 'string' } } as const

export const EDITORIAL_SCHEMA = {
  type: 'object',
  properties: {
    originality: score,
    accuracy: score,
    searchIntent: score,
    readability: score,
    transparency: score,
    practicalValue: score,
    unsupportedClaims: strings,
    uncertainties: strings,
    primaryKeyword: { type: 'string' },
    secondaryKeywords: strings,
  },
  required: ['originality', 'accuracy', 'searchIntent', 'readability', 'transparency', 'practicalValue', 'unsupportedClaims', 'uncertainties'],
} as const

export const CROSSCHECK_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['supports', 'contradicts', 'unrelated'] },
    why: { type: 'string' },
  },
  required: ['verdict', 'why'],
} as const

const FACT_KINDS = ['spec', 'price', 'benchmark', 'statistic', 'date', 'event', 'general']

/** Research fact extraction (at most 8 facts, so a long page never cuts the JSON off). */
export const EXTRACT_SCHEMA = {
  type: 'object',
  properties: {
    facts: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        properties: {
          claim: { type: 'string' },
          evidence: { type: 'string' },
          kind: { type: 'string', enum: FACT_KINDS },
          date: { type: 'string' },
          benchmark: {
            type: 'object',
            properties: {
              who: { type: 'string' },
              independence: { type: 'string', enum: ['vendor', 'independent', 'academic'] },
              environment: { type: 'string' },
              method: { type: 'string' },
            },
            required: ['who', 'independence'],
          },
        },
        required: ['claim', 'evidence', 'kind'],
      },
    },
  },
  required: ['facts'],
}

/** Research brief (article plan). */
export const BRIEF_SCHEMA = {
  type: 'object',
  properties: {
    articleType: { type: 'string', enum: ['news', 'explainer', 'tutorial', 'comparison'] },
    brief: {
      type: 'object',
      properties: {
        objective: { type: 'string' },
        audience: { type: 'string' },
        searchIntent: { type: 'string' },
        originalValue: { type: 'string' },
        mustAvoid: strings,
      },
      required: ['objective', 'audience', 'searchIntent', 'originalValue', 'mustAvoid'],
    },
    misconceptions: strings,
    uncertainties: strings,
    gaps: strings,
  },
  required: ['articleType', 'brief', 'misconceptions', 'uncertainties', 'gaps'],
}
