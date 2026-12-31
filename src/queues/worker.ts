import { UnrecoverableError, Worker, type Job } from 'bullmq'
import { createBullConnection } from './connection'
import {
  POST_GENERATION_QUEUE,
  type GeneratePostJobData,
  type GeneratePostJobResult,
} from './postGeneration.queue'
import {
  SCHEDULER_QUEUE,
  JOB_PUBLISH_SCHEDULED,
  JOB_CLEANUP_DRAFTS,
  JOB_RECHECK_PUBLISHED,
  JOB_DAILY_LOCAL_ARTICLE,
  JOB_CAMPAIGN_RESEARCH,
  registerMaintenanceSchedules,
} from './scheduler.queue'
import { env } from '../config/env'
import { logger } from '../config/logger'
import { connectDatabase, disconnectDatabase } from '../config/database'
import { connectRedis, disconnectRedis } from '../config/redis'
import { generateArticle, GenerationStoppedError } from '../modules/ai/ai.service'
import { runPublishScheduled } from '../modules/scheduler/jobs/publishScheduled.job'
import { runCleanupDrafts } from '../modules/scheduler/jobs/cleanupDrafts.job'
import { runRecheckPublished } from '../modules/scheduler/jobs/recheckPublished.job'
import { runDailyLocalArticle } from '../modules/scheduler/jobs/dailyLocalArticle.job'
import {
  syncCronJobs,
  recordCronRun,
  resolveCronTopic,
} from '../modules/scheduler/scheduler.service'
import {
  runCampaignResearch,
  markItemGenerating,
  markItemGenerated,
  markItemFailed,
} from '../modules/campaigns/campaigns.service'

/**
 * Standalone worker process (npm run worker). Kept separate from the web server
 * so slow AI generation never blocks HTTP request handling and can scale
 * independently.
 */

// Concurrency 1 by default — AI generation is expensive and rate-limited.
// One generation at a time on the local model: two would share 2 CPU cores and 12 GB RAM.
const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY ?? (env.DEFAULT_AI_PROVIDER === 'local' ? 1 : 2))

/** Anthropic/OpenAI errors a retry can't fix (and would only bill again). */
const NON_RETRYABLE_API_ERROR =
  /credit balance is too low|insufficient_quota|invalid x-api-key|authentication_error|permission_error/i

async function processGeneratePost(
  job: Job<GeneratePostJobData, GeneratePostJobResult>,
): Promise<GeneratePostJobResult> {
  // A cron's repeat template carries its whole topic list; pick this run's topic now.
  const topic = job.data.source === 'cron' ? await resolveCronTopic(job.data) : job.data.topic

  logger.info('processing generate-post job', {
    jobId: job.id,
    topic,
    source: job.data.source,
    attempt: job.attemptsMade + 1,
  })

  // Campaign items can be cancelled after their delayed job was queued.
  const itemId = job.data.campaignItemId
  if (itemId && !(await markItemGenerating(itemId))) {
    logger.info('campaign item no longer active — skipping', { jobId: job.id, itemId })
    return { postId: '', slug: '', status: 'SKIPPED' }
  }

  const result = await generateArticle({
    topic,
    categoryId: job.data.categoryId,
    authorId: job.data.authorId,
    ...(job.data.tagIds ? { tagIds: job.data.tagIds } : {}),
    // Scheduled work (cron, campaigns) never spends paid API credit while the local model is
    // the default: only an editor's manual generation may pick a paid provider.
    ...(env.DEFAULT_AI_PROVIDER === 'local' && job.data.source !== 'manual'
      ? { provider: env.WRITER_PROVIDER || ('local' as const) }
      : job.data.provider
        ? { provider: job.data.provider }
        : {}),
    ...(job.data.contentModel ? { contentModel: job.data.contentModel } : {}),
    ...(job.data.autoPublish !== undefined ? { autoPublish: job.data.autoPublish } : {}),
    ...(job.data.cronJobId ? { cronJobId: job.data.cronJobId } : {}),
    ...(job.data.angle ? { angle: job.data.angle } : {}),
    ...(job.data.scheduledFor ? { scheduledFor: new Date(job.data.scheduledFor) } : {}),
    ...(itemId ? { campaignItemId: itemId } : {}),
  }).catch((err: unknown) => {
    // Retries cost money: never retry what can't succeed on a second try — a duplicate or
    // insufficient-research stop, an empty API balance, or a bad API key.
    const message = err instanceof Error ? err.message : String(err)
    if (
      (err instanceof GenerationStoppedError && !err.retryable) ||
      NON_RETRYABLE_API_ERROR.test(message)
    ) {
      throw new UnrecoverableError(message)
    }
    throw err
  })

  // Update CronJob run stats when this generation was cron-triggered.
  if (job.data.source === 'cron' && job.data.cronJobId) {
    await recordCronRun(job.data.cronJobId, 'SUCCESS')
  }
  if (itemId) await markItemGenerated(itemId, result.postId, result.status)

  return { postId: result.postId, slug: result.slug, status: result.status }
}

/** Dispatch scheduler-queue jobs by name. */
async function processScheduler(job: Job): Promise<unknown> {
  switch (job.name) {
    case JOB_PUBLISH_SCHEDULED:
      return runPublishScheduled()
    case JOB_CLEANUP_DRAFTS:
      return runCleanupDrafts()
    case JOB_RECHECK_PUBLISHED:
      return runRecheckPublished()
    case JOB_DAILY_LOCAL_ARTICLE:
      return runDailyLocalArticle()
    case JOB_CAMPAIGN_RESEARCH:
      return runCampaignResearch((job.data as { campaignId: string }).campaignId)
    default:
      logger.warn('unknown scheduler job', { name: job.name })
      return null
  }
}

async function main(): Promise<void> {
  // Workers need their own DB + Redis connections. Start even if the database is unreachable
  // (as in server.ts): jobs that need it fail and retry, and restart-looping helps nothing.
  await connectDatabase().catch((err) =>
    logger.error('Database unreachable at startup — starting anyway', { error: String(err).slice(0, 300) }),
  )
  await connectRedis()

  const workers: Worker[] = []

  const postGenWorker = new Worker<GeneratePostJobData, GeneratePostJobResult>(
    POST_GENERATION_QUEUE,
    processGeneratePost,
    { connection: createBullConnection(), concurrency: CONCURRENCY },
  )

  postGenWorker.on('completed', (job, result) => {
    logger.info('job completed', { jobId: job.id, postId: result.postId })
  })
  postGenWorker.on('failed', (job, err) => {
    logger.error('job failed', {
      jobId: job?.id,
      attempt: job?.attemptsMade,
      error: err.message,
    })
    // Record a cron failure only once retries are exhausted.
    if (
      job?.data?.source === 'cron' &&
      job.data.cronJobId &&
      job.attemptsMade >= (job.opts.attempts ?? 1)
    ) {
      void recordCronRun(job.data.cronJobId, 'FAILED')
    }
    const finalAttempt =
      err.name === 'UnrecoverableError' || (job?.attemptsMade ?? 0) >= (job?.opts.attempts ?? 1)
    if (job?.data?.campaignItemId && finalAttempt) {
      void markItemFailed(job.data.campaignItemId, err.message)
    }
  })
  postGenWorker.on('error', (err) => logger.error('worker error', { error: err.message }))
  workers.push(postGenWorker)

  // Two at a time, so a long daily-article run never holds up publish-scheduled (every 5 min).
  const schedulerWorker = new Worker(SCHEDULER_QUEUE, processScheduler, {
    connection: createBullConnection(),
    concurrency: 2,
  })
  schedulerWorker.on('completed', (job, result) => {
    logger.info('scheduler job completed', { name: job.name, result })
  })
  schedulerWorker.on('failed', (job, err) => {
    logger.error('scheduler job failed', { name: job?.name, error: err.message })
  })
  schedulerWorker.on('error', (err) =>
    logger.error('scheduler worker error', { error: err.message }),
  )
  workers.push(schedulerWorker)

  // Register fixed maintenance schedules + sync DB-defined generation crons.
  await registerMaintenanceSchedules()
  // Schedulers already in Redis keep running if the database can't be read for the sync.
  await syncCronJobs().catch((err) =>
    logger.error('cron job sync skipped (database unreachable?)', { error: String(err).slice(0, 300) }),
  )

  logger.info(
    `👷 Worker started (concurrency ${CONCURRENCY}) — queues: ${POST_GENERATION_QUEUE}, ${SCHEDULER_QUEUE}`,
  )

  // ── Graceful shutdown ──────────────────────────────────────
  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info(`${signal} received — closing workers`)
    await Promise.all(workers.map((w) => w.close()))
    await disconnectDatabase()
    await disconnectRedis()
    logger.info('Worker shutdown complete')
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

main().catch((err) => {
  logger.error('Fatal worker error', {
    error: err instanceof Error ? err.message : String(err),
  })
  process.exit(1)
})
