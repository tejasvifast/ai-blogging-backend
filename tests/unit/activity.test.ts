/**
 * Admin → Server activity: every section is read from shared state (BullMQ, database, local
 * model server, worker log files); a failing section doesn't break the others; log lines are
 * parsed, de-noised and redacted.
 */
jest.mock('../../src/config/database', () => ({
  prisma: {
    $queryRaw: jest.fn(async () => [{ ok: 1 }]),
    researchTopic: { findMany: jest.fn() },
    post: { findMany: jest.fn(async () => []) },
    articleReview: { findMany: jest.fn(async () => []) },
    generationLog: { findMany: jest.fn(async () => []) },
  },
}))
jest.mock('../../src/config/redis', () => ({ redis: { ping: jest.fn(async () => 'PONG') } }))
const fakeQueue = {
  getJobCounts: jest.fn(async () => ({ active: 1, waiting: 0, delayed: 0, failed: 0, completed: 5 })),
  getJobs: jest.fn(async (states: string[]) =>
    states.includes('active')
      ? [{ id: '2819', name: 'daily-local-article', processedOn: Date.now() - 60_000 }]
      : [
          { id: '1', name: 'publish-scheduled', returnvalue: { published: 0, heldAsDraft: 0 }, finishedOn: 2, processedOn: 1 },
          { id: '2', name: 'publish-scheduled', returnvalue: { published: 1, heldAsDraft: 0 }, finishedOn: 3, processedOn: 1 },
        ],
  ),
  getJobSchedulers: jest.fn(async () => [{ key: 'daily-local-article', name: 'daily-local-article', pattern: '30 1 * * *', tz: 'Asia/Kolkata', next: Date.parse('2026-12-24T20:00:00Z') }]),
}
jest.mock('../../src/queues/scheduler.queue', () => ({ schedulerQueue: fakeQueue }))
jest.mock('../../src/queues/postGeneration.queue', () => ({ postGenerationQueue: fakeQueue }))

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prisma } from '../../src/config/database'
import { env } from '../../src/config/env'
import { getServerActivity, parseLogLine, redact } from '../../src/modules/activity/activity.service'

const realFetch = global.fetch
beforeEach(() => {
  ;(prisma.researchTopic.findMany as jest.Mock).mockResolvedValue([
    { id: 't1', title: 'Quantum chip ships', status: 'SELECTED', note: 'writing (anthropic) (since 16:40 IST)', postId: null, createdAt: new Date() },
    { id: 't2', title: 'Router flaw patched', status: 'WRITTEN', note: 'passed', postId: 'p1', createdAt: new Date() },
  ])
  global.fetch = jest.fn(async () => ({ json: async () => ({ models: [{ name: 'qwen3.5:4b', size: 3.9e9, expires_at: '2026-12-24T11:00:00Z' }] }) })) as never
})
afterAll(() => {
  global.fetch = realFetch
})

describe('getServerActivity', () => {
  it('reports services, running jobs, schedules and today’s topics', async () => {
    const a = await getServerActivity()
    expect(a.services).toMatchObject({ database: { ok: true }, redis: { ok: true }, localModel: { ok: true, loaded: [{ name: 'qwen3.5:4b', sizeGb: 3.9 }] } })
    expect(a.jobs).toMatchObject({
      scheduler: { counts: { active: 1 }, active: [{ id: '2819', name: 'daily-local-article' }] },
      schedules: [{ name: 'daily-local-article', pattern: '30 1 * * *', nextRunAt: '2026-12-24T20:00:00.000Z' }],
    })
    // A publish-scheduled run that did nothing is hidden; one that published is shown.
    expect((a.jobs as { scheduler: { recent: Array<{ id: string }> } }).scheduler.recent.map((j) => j.id)).toEqual(['2'])
    expect(a.today).toMatchObject({ passed: 1, topics: [{ status: 'SELECTED', note: 'writing (anthropic) (since 16:40 IST)' }, { status: 'WRITTEN' }] })
  })

  it('a section that fails comes back as { error } and the rest still render', async () => {
    ;(prisma.researchTopic.findMany as jest.Mock).mockRejectedValue(new Error('db down'))
    global.fetch = jest.fn(async () => {
      throw new Error('connection refused')
    }) as never
    const a = await getServerActivity()
    expect(a.today).toEqual({ error: 'db down' })
    expect(a.services).toMatchObject({ localModel: { ok: false, loaded: [] }, database: { ok: true } })
    expect(a.jobs).not.toHaveProperty('error')
  })

  it('reads the newest worker log lines from the configured files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'activity-'))
    const out = join(dir, 'out.log')
    const err = join(dir, 'err.log')
    writeFileSync(
      out,
      [
        '2026-12-24T10:50:00: {"level":"info","message":"scheduler job completed","name":"publish-scheduled","result":{"heldAsDraft":0,"published":0},"timestamp":"2026-12-24T10:50:00.596Z"}',
        '2026-12-24T11:17:51: {"level":"info","message":"web research done","topic":"Quantum chip ships","verifiedFacts":24,"service":"ai-blogging-backend","timestamp":"2026-12-24T11:17:51.238Z"}',
      ].join('\n'),
    )
    writeFileSync(err, '2026-12-24T11:20:00: {"level":"error","message":"boom","timestamp":"2026-12-24T11:20:00.000Z"}\n')
    const saved = env.WORKER_LOG_FILES
    ;(env as { WORKER_LOG_FILES: string }).WORKER_LOG_FILES = `${out}, ${err}, ${join(dir, 'missing.log')}`
    try {
      const a = await getServerActivity()
      expect(a.log).toEqual([
        { time: '2026-12-24T11:20:00.000Z', level: 'error', message: 'boom', details: null },
        { time: '2026-12-24T11:17:51.238Z', level: 'info', message: 'web research done', details: '{"topic":"Quantum chip ships","verifiedFacts":24}' },
      ])
    } finally {
      ;(env as { WORKER_LOG_FILES: string }).WORKER_LOG_FILES = saved
    }
  })

  it('without configured log files the log section is null', async () => {
    expect((await getServerActivity()).log).toBeNull()
  })
})

describe('log lines', () => {
  it('parses pm2 lines, strips colour codes and keeps non-JSON text', () => {
    expect(parseLogLine('2026-12-24T10:00:00: \x1b[32mplain text\x1b[39m')).toEqual({
      time: '2026-12-24T10:00:00Z',
      level: 'info',
      message: 'plain text',
      details: null,
    })
    expect(parseLogLine('')).toBeNull()
  })

  it('redacts keys and tokens', () => {
    expect(redact('key sk-ant-api03-abcdefghijklmnop used')).toBe('key [redacted] used')
    expect(redact('Authorization: Bearer eyJhbGciOi.x.y')).not.toMatch(/eyJ|Bearer/)
    expect(redact('{"apiKey":"abc123","topic":"x"}')).toBe('{"apiKey":"[redacted]","topic":"x"}')
    expect(redact('token=abc123 other')).toBe('token="[redacted]" other')
  })
})
