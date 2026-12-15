import type { ResearchMode } from '@prisma/client'
import { prisma } from '../../../config/database'
import { toSlug } from '../../../utils/text'
import type { AIProviderName } from '../../ai/providers/types'
import { researchWithWebSearch } from './webSearch.research'
import { researchWithGoogleTrends } from './googleTrends.research'
import type { ResearchedTopic, ResearchResult } from './types'
import { formatAudienceForPrompt, getAudienceInsights } from '../../analytics/audience.service'

/** Extra research rounds to top up when dedupe drops too many ideas. */
const MAX_ROUNDS = 3

const STOPWORDS = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'for', 'on', 'with', 'is', 'your', 'you', 'how', 'why', 'what'])

function wordSet(title: string): Set<string> {
  return new Set(toSlug(title).split('-').filter((w) => w && !STOPWORDS.has(w)))
}

/** Jaccard similarity of significant words — catches light paraphrases. */
export function isNearDuplicate(a: string, b: string, threshold = 0.75): boolean {
  if (toSlug(a) === toSlug(b)) return true
  const wa = wordSet(a)
  const wb = wordSet(b)
  if (wa.size === 0 || wb.size === 0) return false
  let inter = 0
  for (const w of wa) if (wb.has(w)) inter++
  return inter / (wa.size + wb.size - inter) >= threshold
}

/** Keep topics that don't duplicate each other or anything in `existing`. */
export function dedupeTopics(candidates: ResearchedTopic[], existing: string[]): ResearchedTopic[] {
  const seen = [...existing]
  const kept: ResearchedTopic[] = []
  for (const c of candidates) {
    if (seen.some((s) => isNearDuplicate(c.title, s))) continue
    kept.push(c)
    seen.push(c.title)
  }
  return kept
}

export interface ResearchTopicsInput {
  mode: ResearchMode
  seedTopic: string
  count: number
  geo: string
  provider?: AIProviderName
  /** Titles already in the campaign (for single-item regeneration). */
  alsoExclude?: string[]
}

/**
 * Research `count` unique, trending ideas for a seed topic. Dedupes against
 * every existing post title and tops up with extra rounds if needed.
 */
export async function researchTopics(input: ResearchTopicsInput): Promise<ResearchResult> {
  if (input.mode === 'MANUAL') throw new Error('MANUAL campaigns have no research step')
  const posts = await prisma.post.findMany({
    select: { title: true },
    orderBy: { createdAt: 'desc' },
    take: 2000,
  })
  const existing = [...posts.map((p) => p.title), ...(input.alsoExclude ?? [])]
  // Steer ideas towards what US/UK readers already read and search for.
  const audience = formatAudienceForPrompt(await getAudienceInsights())

  const topics: ResearchedTopic[] = []
  const rounds: Record<string, unknown>[] = []
  let cost = 0

  for (let round = 0; round < MAX_ROUNDS && topics.length < input.count; round++) {
    const need = input.count - topics.length
    const req = {
      seedTopic: input.seedTopic,
      // Ask for a little extra so dedupe still leaves enough.
      count: Math.min(need + Math.ceil(need * 0.2) + 1, 130),
      geo: input.geo,
      exclude: [...topics.map((t) => t.title), ...existing.slice(0, 60)],
      ...(audience ? { audience } : {}),
    }
    const res =
      input.mode === 'WEB_SEARCH'
        ? await researchWithWebSearch(req)
        : await researchWithGoogleTrends(req, input.provider)

    rounds.push(res.meta)
    cost += typeof res.meta.cost === 'number' ? res.meta.cost : 0
    topics.push(...dedupeTopics(res.topics, [...existing, ...topics.map((t) => t.title)]))
  }

  return { topics: topics.slice(0, input.count), meta: { mode: input.mode, cost, rounds } }
}
