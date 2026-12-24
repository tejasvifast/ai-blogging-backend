import { Queue } from 'bullmq'
import { queueConnection } from './connection'
import { env } from '../config/env'
import { logger } from '../config/logger'

export const SCHEDULER_QUEUE = 'scheduler'

/** Fixed maintenance job names processed by the worker. */
export const JOB_PUBLISH_SCHEDULED = 'publish-scheduled'
export const JOB_CLEANUP_DRAFTS = 'cleanup-drafts'
/** Post-publication accuracy re-check of live articles (TECHSAHI_QUALITY_STANDARDS.md §7). */
export const JOB_RECHECK_PUBLISHED = 'recheck-published'
/** Daily articles: local research and checks, WRITER_PROVIDER writes (DAILY_LOCAL_ARTICLE). */
export const JOB_DAILY_LOCAL_ARTICLE = 'daily-local-article'
/** Scheduler id of the morning catch-up run of the same job (fills what the night run missed). */
const DAILY_CATCHUP_SCHEDULER = 'daily-local-article-catchup'
/** One-off: research trending ideas for a topic campaign. */
export const JOB_CAMPAIGN_RESEARCH = 'campaign-research'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const schedulerQueue = new Queue(SCHEDULER_QUEUE, {
  connection: queueConnection(),
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: { age: 24 * 3600, count: 200 },
    removeOnFail: { age: 7 * 24 * 3600 },
  },
})

/**
 * Register the fixed maintenance schedules. Uses BullMQ Job Schedulers, which
 * are idempotent by id — safe to call on every boot.
 *   publish-scheduled → every 5 minutes
 *   cleanup-drafts    → daily at 3 AM (reports stale drafts; deletes nothing)
 *   recheck-published → manual only (Admin → Scheduler); re-verifies 5 live articles
 */
export async function registerMaintenanceSchedules(): Promise<void> {
  await schedulerQueue.upsertJobScheduler(
    JOB_PUBLISH_SCHEDULED,
    { pattern: '*/5 * * * *' },
    { name: JOB_PUBLISH_SCHEDULED },
  )
  await schedulerQueue.upsertJobScheduler(
    JOB_CLEANUP_DRAFTS,
    { pattern: '0 3 * * *' },
    { name: JOB_CLEANUP_DRAFTS },
  )
  // The post-publication re-check is manual (Admin → Scheduler → run now); remove the
  // daily schedule earlier deploys registered.
  // Free with the local model: audit 3 live articles nightly at 05:00 IST (after the daily
  // writing run). With a paid provider it stays manual (Admin → Scheduler).
  if (env.DEFAULT_AI_PROVIDER === 'local') {
    await schedulerQueue.upsertJobScheduler(
      JOB_RECHECK_PUBLISHED,
      { pattern: '0 5 * * *', tz: 'Asia/Kolkata' },
      { name: JOB_RECHECK_PUBLISHED, opts: { attempts: 1 } },
    )
  } else {
    await schedulerQueue.removeJobScheduler(JOB_RECHECK_PUBLISHED)
  }
  // Night run (01:30 IST) so CPU inference doesn't slow the site for readers, and a morning
  // catch-up (08:30 IST) that tops up to DAILY_ARTICLES when the night run got fewer.
  if (env.DAILY_LOCAL_ARTICLE) {
    await schedulerQueue.upsertJobScheduler(
      JOB_DAILY_LOCAL_ARTICLE,
      { pattern: '30 1 * * *', tz: 'Asia/Kolkata' },
      { name: JOB_DAILY_LOCAL_ARTICLE, opts: { attempts: 1 } },
    )
    await schedulerQueue.upsertJobScheduler(
      DAILY_CATCHUP_SCHEDULER,
      { pattern: '30 8 * * *', tz: 'Asia/Kolkata' },
      { name: JOB_DAILY_LOCAL_ARTICLE, opts: { attempts: 1 } },
    )
  } else {
    await schedulerQueue.removeJobScheduler(JOB_DAILY_LOCAL_ARTICLE)
    await schedulerQueue.removeJobScheduler(DAILY_CATCHUP_SCHEDULER)
  }
  logger.info(
    'maintenance schedules registered (publish-scheduled: */5m, cleanup-drafts: 3AM, recheck-published: ' + (env.DEFAULT_AI_PROVIDER === 'local' ? '05:00 IST local audit)' : 'manual)'),
  )
}
