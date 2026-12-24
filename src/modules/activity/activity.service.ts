import { open } from 'node:fs/promises'
import type { Job, Queue } from 'bullmq'
import { prisma } from '../../config/database'
import { env } from '../../config/env'
import { redis } from '../../config/redis'
import { postGenerationQueue } from '../../queues/postGeneration.queue'
import { schedulerQueue } from '../../queues/scheduler.queue'

/**
 * Admin → Server activity: what the server is doing right now. The worker is a separate
 * process, so everything comes from shared state — Redis/BullMQ, the database, the local model
 * server and the worker's pm2 log files. Each section is read on its own; one that fails comes
 * back as { error } and the rest still render.
 */

const IST_MS = 5.5 * 3600e3
const istDay = (d = new Date()) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10)
/** Bytes read from the end of each log file. */
const LOG_TAIL_BYTES = 256 * 1024
const LOG_LINES = 60
const SECTION_TIMEOUT_MS = 5000

type Section<T> = T | { error: string }

async function section<T>(read: () => Promise<T>): Promise<Section<T>> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), SECTION_TIMEOUT_MS)
      }),
    ])
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

async function services() {
  const [db, cache, models] = await Promise.allSettled([
    prisma.$queryRaw`SELECT 1`,
    redis.ping(),
    fetch(`${env.LOCAL_AI_URL.replace(/\/$/, '')}/api/ps`, { signal: AbortSignal.timeout(2000) }).then(
      (r) => r.json() as Promise<{ models?: Array<{ name: string; size?: number; expires_at?: string }> }>,
    ),
  ])
  return {
    api: { ok: true, uptimeSeconds: Math.round(process.uptime()) },
    database: { ok: db.status === 'fulfilled' },
    redis: { ok: cache.status === 'fulfilled' && cache.value === 'PONG' },
    localModel:
      models.status === 'fulfilled'
        ? {
            ok: true,
            loaded: (models.value.models ?? []).map((m) => ({
              name: m.name,
              sizeGb: m.size ? +(m.size / 1e9).toFixed(1) : null,
              unloadsAt: m.expires_at ?? null,
            })),
          }
        : { ok: false, loaded: [] },
  }
}

function settings() {
  return {
    writer: env.WRITER_PROVIDER || env.DEFAULT_AI_PROVIDER,
    writerModel: (env.WRITER_PROVIDER || env.DEFAULT_AI_PROVIDER) === 'local' ? env.LOCAL_AI_MODEL : env.DEFAULT_AI_MODEL,
    localModels: [env.LOCAL_AI_HELPER_MODEL, env.LOCAL_AI_MODEL].filter(Boolean),
    dailyArticles: env.DAILY_LOCAL_ARTICLE ? env.DAILY_ARTICLES : 0,
    autoPublish: env.DAILY_AUTO_PUBLISH,
    autoReview: env.AUTO_REVIEW,
    webResearch: env.WEB_RESEARCH,
  }
}

/** A publish-scheduled run that published and held nothing is noise. */
const isNoise = (job: Job) =>
  job.name === 'publish-scheduled' &&
  !job.failedReason &&
  !(job.returnvalue as { published?: number; heldAsDraft?: number } | null)?.published &&
  !(job.returnvalue as { published?: number; heldAsDraft?: number } | null)?.heldAsDraft

const brief = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v).slice(0, 300))

async function queueState(queue: Queue) {
  const [counts, active, finished] = await Promise.all([
    queue.getJobCounts('active', 'waiting', 'delayed', 'failed', 'completed'),
    queue.getJobs(['active'], 0, 9),
    queue.getJobs(['completed', 'failed'], 0, 40, false),
  ])
  const now = Date.now()
  return {
    counts,
    active: active.map((j) => ({
      id: j.id,
      name: j.name,
      startedAt: j.processedOn ? new Date(j.processedOn).toISOString() : null,
      elapsedSeconds: j.processedOn ? Math.round((now - j.processedOn) / 1000) : null,
    })),
    recent: finished
      .filter((j) => !isNoise(j))
      .sort((a, b) => (b.finishedOn ?? 0) - (a.finishedOn ?? 0))
      .slice(0, 10)
      .map((j) => ({
        id: j.id,
        name: j.name,
        state: j.failedReason ? 'failed' : 'completed',
        finishedAt: j.finishedOn ? new Date(j.finishedOn).toISOString() : null,
        durationSeconds: j.finishedOn && j.processedOn ? Math.round((j.finishedOn - j.processedOn) / 1000) : null,
        result: j.failedReason ? j.failedReason.slice(0, 300) : brief(j.returnvalue),
      })),
  }
}

async function jobs() {
  const [scheduler, generation, schedules] = await Promise.all([
    queueState(schedulerQueue),
    queueState(postGenerationQueue),
    schedulerQueue.getJobSchedulers(0, 50),
  ])
  return {
    scheduler,
    generation,
    schedules: schedules
      .map((s) => ({
        id: s.key,
        name: s.name,
        pattern: s.pattern ?? (s.every ? `every ${Math.round(Number(s.every) / 60000)} min` : null),
        timezone: s.tz ?? null,
        nextRunAt: s.next ? new Date(s.next).toISOString() : null,
      }))
      .sort((a, b) => (a.nextRunAt ?? '').localeCompare(b.nextRunAt ?? '')),
  }
}

async function today() {
  const day = istDay()
  const topics = await prisma.researchTopic.findMany({
    where: { day },
    orderBy: { createdAt: 'asc' },
    select: { id: true, title: true, status: true, note: true, postId: true, createdAt: true },
  })
  return {
    day,
    target: env.DAILY_LOCAL_ARTICLE ? env.DAILY_ARTICLES : 0,
    passed: topics.filter((t) => t.status === 'WRITTEN').length,
    topics: topics.map((t) => ({ ...t, note: t.note?.slice(0, 400) ?? null })),
  }
}

async function publishing() {
  const dayStart = new Date(Date.parse(`${istDay()}T00:00:00Z`) - IST_MS)
  const [scheduled, publishedToday] = await Promise.all([
    prisma.post.findMany({
      where: { status: 'SCHEDULED' },
      orderBy: { scheduledFor: 'asc' },
      take: 20,
      select: { id: true, title: true, slug: true, scheduledFor: true, reviewStatus: true },
    }),
    prisma.post.findMany({
      where: { status: 'PUBLISHED', publishedAt: { gte: dayStart } },
      orderBy: { publishedAt: 'desc' },
      take: 20,
      select: { id: true, title: true, slug: true, publishedAt: true, isAIGenerated: true },
    }),
  ])
  return { scheduled, publishedToday }
}

async function recent() {
  const [reviews, generations] = await Promise.all([
    prisma.articleReview.findMany({
      orderBy: { createdAt: 'desc' },
      take: 8,
      select: { id: true, status: true, decidedBy: true, reasons: true, createdAt: true, post: { select: { id: true, title: true } } },
    }),
    prisma.generationLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 8,
      select: { id: true, status: true, provider: true, model: true, durationMs: true, cost: true, error: true, postId: true, createdAt: true },
    }),
  ])
  return {
    reviews: reviews.map((r) => ({ ...r, reasons: (Array.isArray(r.reasons) ? r.reasons : []).slice(0, 6) })),
    generations: generations.map((g) => ({ ...g, error: g.error?.slice(0, 300) ?? null })),
  }
}

// ── Worker log ──────────────────────────────────────────────────

export interface LogLine {
  time: string
  level: string
  message: string
  details: string | null
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/sk-[A-Za-z0-9_-]{10,}/g, '[redacted]'],
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  [/("?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)"?\s*[:=]\s*)("[^"]*"|[^\s,}]+)/gi, '$1"[redacted]"'],
]

export function redact(text: string): string {
  return SECRET_PATTERNS.reduce((t, [re, to]) => t.replace(re, to), text)
}

// eslint-disable-next-line no-control-regex -- terminal colour codes
const ANSI = /\x1b\[[0-9;]*m/g
const NOISE = /"name":"publish-scheduled","result":\{"heldAsDraft":0,"published":0\}|^\s*$/

/** One pm2 log line ("2026-12-24T10:46:29: {json}") → a readable entry; null for noise. */
export function parseLogLine(raw: string): LogLine | null {
  const line = raw.replace(ANSI, '').trim()
  if (NOISE.test(line)) return null
  const m = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}):\s?(.*)$/)
  const body = m ? m[2]! : line
  try {
    const json = JSON.parse(body) as Record<string, unknown>
    const { level, message, timestamp, service: _service, ...rest } = json
    void _service
    return {
      time: typeof timestamp === 'string' ? timestamp : m ? `${m[1]}Z` : '',
      level: typeof level === 'string' ? level : 'info',
      message: redact(String(message ?? '')).slice(0, 300),
      details: Object.keys(rest).length ? redact(JSON.stringify(rest)).slice(0, 400) : null,
    }
  } catch {
    return { time: m ? `${m[1]}Z` : '', level: 'info', message: redact(body).slice(0, 300), details: null }
  }
}

async function tail(path: string): Promise<string[]> {
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    const length = Math.min(size, LOG_TAIL_BYTES)
    const buf = Buffer.alloc(length)
    await file.read(buf, 0, length, size - length)
    const lines = buf.toString('utf8').split('\n')
    // The first line may be cut in half when we didn't read from the start.
    return length < size ? lines.slice(1) : lines
  } finally {
    await file.close()
  }
}

async function workerLog(): Promise<LogLine[] | null> {
  const files = env.WORKER_LOG_FILES.split(',').map((f) => f.trim()).filter(Boolean)
  if (!files.length) return null
  const lines = (await Promise.all(files.map((f) => tail(f).catch(() => [] as string[])))).flat()
  return lines
    .map(parseLogLine)
    .filter((l): l is LogLine => l !== null)
    .sort((a, b) => b.time.localeCompare(a.time))
    .slice(0, LOG_LINES)
}

export async function getServerActivity() {
  const [svc, jobState, todayState, publish, recentState, log] = await Promise.all([
    section(services),
    section(jobs),
    section(today),
    section(publishing),
    section(recent),
    section(workerLog),
  ])
  return {
    generatedAt: new Date().toISOString(),
    services: svc,
    settings: settings(),
    jobs: jobState,
    today: todayState,
    publishing: publish,
    recent: recentState,
    log,
  }
}
