import type { GeneratePostJobData } from '../../../queues/postGeneration.queue'
import type { AIProviderName } from '../../ai/providers/types'

/**
 * Shape of CronJob.config for a generation cron. Stored as JSON in the DB.
 * `authorId` is injected by the controller from the creating admin.
 */
export interface CronGenerationConfig {
  topic?: string
  topics?: string[]
  categoryId: string
  authorId: string
  tagIds?: string[]
  provider?: AIProviderName
  contentModel?: string
  autoPublish?: boolean
}

/** All topics a cron can write about, in order (`topics` wins over `topic`). */
function cronTopics(config: CronGenerationConfig): string[] {
  const topics = (config.topics ?? []).map((t) => t.trim()).filter(Boolean)
  if (topics.length > 0) return topics
  if (config.topic?.trim()) return [config.topic.trim()]
  throw new Error('Cron generation config has no topic or topics')
}

/**
 * Turn a CronJob's stored config into the generate-post payload used as the
 * repeat template. The template is fixed when the cron is synced, so it
 * carries the whole topic list; the worker picks the topic for each run with
 * {@link pickCronTopic}. `topic` is the first one, used for logging and as a
 * fallback.
 */
export function cronConfigToJobData(
  cronJobId: string,
  config: CronGenerationConfig,
): GeneratePostJobData {
  const topics = cronTopics(config)
  return {
    topic: topics[0] as string,
    ...(topics.length > 1 ? { topics } : {}),
    categoryId: config.categoryId,
    authorId: config.authorId,
    ...(config.tagIds ? { tagIds: config.tagIds } : {}),
    ...(config.provider ? { provider: config.provider } : {}),
    ...(config.contentModel ? { contentModel: config.contentModel } : {}),
    ...(config.autoPublish !== undefined ? { autoPublish: config.autoPublish } : {}),
    source: 'cron',
    cronJobId,
  }
}

/**
 * Topic for one cron run: rotate through the list by the cron's run count, so
 * every topic is used once before any repeats (and a retry of the same run
 * keeps its topic, because the count only moves when a run finishes).
 */
export function pickCronTopic(topics: string[], runCount: number): string {
  if (topics.length === 0) throw new Error('No topics to pick from')
  const index = ((runCount % topics.length) + topics.length) % topics.length
  return topics[index] as string
}
