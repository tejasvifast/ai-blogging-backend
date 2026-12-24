/**
 * Daily articles: only passing articles count toward DAILY_ARTICLES (held drafts don't stop the
 * run), passing ones are scheduled for a publishing slot when DAILY_AUTO_PUBLISH is on, and two
 * runs never overlap.
 */
jest.mock('../../src/config/database', () => ({
  prisma: {
    researchTopic: {
      count: jest.fn(async () => 0),
      findMany: jest.fn(async () => []),
      create: jest.fn(async () => ({ id: 'row' })),
      update: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    post: { findMany: jest.fn(async () => []) },
    user: { findFirst: jest.fn(async () => ({ id: 'admin' })) },
    category: { findMany: jest.fn(async () => [{ id: 'c1', slug: 'technology' }]) },
  },
}))
jest.mock('../../src/modules/ai/ai.service', () => ({ generateArticle: jest.fn() }))
jest.mock('../../src/modules/ai/research.local', () => ({
  fetchFeeds: jest.fn(async () => []),
  rankTopics: jest.fn(),
  relatedLinks: jest.fn(async () => []),
}))
jest.mock('../../src/modules/ai/websearch', () => ({ newsCoverage: jest.fn(async () => ({ publishers: [], hits: [] })) }))
jest.mock('../../src/utils/email', () => ({ sendEmail: jest.fn(async () => undefined) }))

import { prisma } from '../../src/config/database'
import { env } from '../../src/config/env'
import { generateArticle } from '../../src/modules/ai/ai.service'
import { rankTopics } from '../../src/modules/ai/research.local'
import { sendEmail } from '../../src/utils/email'
import { nextPublishSlot, researchable, runDailyLocalArticle } from '../../src/modules/scheduler/jobs/dailyLocalArticle.job'

const ist = (iso: string) => new Date(`${iso}+05:30`)

describe('nextPublishSlot', () => {
  it('uses the next free 09:00 / 13:00 / 18:00 IST slot', () => {
    expect(nextPublishSlot(ist('2026-12-25T03:00:00'), [])).toEqual(ist('2026-12-25T09:00:00'))
    expect(nextPublishSlot(ist('2026-12-25T03:00:00'), [ist('2026-12-25T09:00:00')])).toEqual(ist('2026-12-25T13:00:00'))
    expect(nextPublishSlot(ist('2026-12-25T12:55:00'), [])).toEqual(ist('2026-12-25T18:00:00'))
  })

  it('after the last slot, publishes soon and spaces articles two hours apart', () => {
    const now = ist('2026-12-25T19:00:00')
    expect(nextPublishSlot(now, [])).toEqual(ist('2026-12-25T19:10:00'))
    expect(nextPublishSlot(now, [ist('2026-12-25T18:00:00')])).toEqual(ist('2026-12-25T20:00:00'))
    expect(nextPublishSlot(now, [ist('2026-12-25T19:10:00')])).toEqual(ist('2026-12-25T21:10:00'))
  })
})

describe('researchable', () => {
  const topic = (title: string, domains: number, official = true) =>
    ({ title, category: 'technology', items: [], domains, official, score: 1 }) as never
  it('skips vague titles and stories only one site covered', () => {
    expect(researchable(topic('Animating worlds', 3), 9)).toBe(false)
    expect(researchable(topic('Samsung unveils Bespoke AI fridge at CES', 1), 1)).toBe(false)
    expect(researchable(topic('Samsung unveils Bespoke AI fridge at CES', 1), 2)).toBe(true)
    expect(researchable(topic('Samsung unveils Bespoke AI fridge at CES', 2, false), 0)).toBe(true)
  })
})

describe('runDailyLocalArticle', () => {
  const e = env as { DAILY_ARTICLES: number; DAILY_AUTO_PUBLISH: boolean }
  const saved = { a: e.DAILY_ARTICLES, p: e.DAILY_AUTO_PUBLISH }
  const topics = ['Quantum chip ships', 'Browser drops cookies', 'Rust kernel driver', 'Satellite phone launch', 'GPU price cut', 'Router flaw patched']
  const candidates = topics.map((title, i) => ({
    title,
    category: 'technology',
    items: [{ title, url: `https://site${i}.example.com/a`, publishedAt: null, summary: '', categories: [], feed: { name: 'Feed', official: true } }],
    domains: 2,
    official: true,
    score: 10 - i,
  }))

  beforeEach(() => {
    jest.clearAllMocks()
    Object.assign(e, { DAILY_ARTICLES: 3, DAILY_AUTO_PUBLISH: true })
    ;(rankTopics as jest.Mock).mockReturnValue(candidates)
  })
  afterAll(() => Object.assign(e, { DAILY_ARTICLES: saved.a, DAILY_AUTO_PUBLISH: saved.p }))

  it('keeps trying topics until 3 pass; held drafts do not count; passing ones get a slot', async () => {
    const reviews = ['PASS', 'NEEDS_REVISION', 'PASS', 'FAIL', 'PASS', 'PASS']
    ;(generateArticle as jest.Mock).mockImplementation(async () => {
      const reviewStatus = reviews.shift()
      return { postId: 'p', slug: 's', status: reviewStatus === 'PASS' ? 'SCHEDULED' : 'DRAFT', reviewStatus }
    })
    const result = await runDailyLocalArticle()
    expect(generateArticle).toHaveBeenCalledTimes(5)
    expect(result.written).toHaveLength(3)
    const statuses = (prisma.researchTopic.update as jest.Mock).mock.calls.map((c) => c[0].data.status)
    expect(statuses).toEqual(['WRITTEN', 'HELD', 'WRITTEN', 'HELD', 'WRITTEN'])
    const input = (generateArticle as jest.Mock).mock.calls[0][0]
    expect(input).toMatchObject({ requireEditor: false, autoPublish: false })
    expect(input.scheduledFor).toBeInstanceOf(Date)
    expect((sendEmail as jest.Mock).mock.calls[0][0].text).toMatch(/Held as drafts/)
  })

  it('shows the current step on the topic row while it runs, then the outcome', async () => {
    e.DAILY_ARTICLES = 1
    ;(generateArticle as jest.Mock).mockImplementation(async (input: { onStage: (s: string) => void }) => {
      input.onStage('cross-checking claims on the web')
      await new Promise((r) => setTimeout(r, 1))
      return { postId: 'p', slug: 's', status: 'SCHEDULED', reviewStatus: 'PASS' }
    })
    await runDailyLocalArticle()
    const notes = (prisma.researchTopic.update as jest.Mock).mock.calls.map((c) => c[0].data.note)
    expect(notes[0]).toMatch(/^cross-checking claims on the web \(since \d\d:\d\d IST\)$/)
    expect(notes.at(-1)).toMatch(/^passed — goes live \d{4}-\d\d-\d\d \d\d:\d\d IST$/)
  })

  it('topics left "in progress" by a stopped run are marked interrupted and can be tried again', async () => {
    e.DAILY_ARTICLES = 1
    ;(generateArticle as jest.Mock).mockResolvedValue({ postId: 'p', slug: 's', status: 'SCHEDULED', reviewStatus: 'PASS' })
    await runDailyLocalArticle()
    expect(prisma.researchTopic.updateMany).toHaveBeenCalledWith({
      where: { day: expect.any(String), status: 'SELECTED' },
      data: { status: 'INTERRUPTED', note: expect.stringMatching(/interrupted/) },
    })
    // Interrupted topics aren't in the "already tried" list.
    const tried = (prisma.researchTopic.findMany as jest.Mock).mock.calls[0][0].where.status.in
    expect(tried).not.toContain('INTERRUPTED')
  })

  it('without DAILY_AUTO_PUBLISH, articles wait for the editor and get no slot', async () => {
    e.DAILY_AUTO_PUBLISH = false
    ;(generateArticle as jest.Mock).mockResolvedValue({ postId: 'p', slug: 's', status: 'DRAFT', reviewStatus: 'PASS' })
    await runDailyLocalArticle()
    const input = (generateArticle as jest.Mock).mock.calls[0][0]
    expect(input.requireEditor).toBe(true)
    expect(input.scheduledFor).toBeUndefined()
  })

  it('a second run while one is going is skipped (night run still busy at the catch-up)', async () => {
    let finish!: () => void
    ;(generateArticle as jest.Mock).mockImplementation(
      () => new Promise((resolve) => (finish = () => resolve({ postId: 'p', slug: 's', status: 'SCHEDULED', reviewStatus: 'PASS' }))),
    )
    e.DAILY_ARTICLES = 1
    const first = runDailyLocalArticle()
    await new Promise((r) => setTimeout(r, 5))
    await expect(runDailyLocalArticle()).resolves.toEqual({ status: 'skipped', written: [] })
    finish()
    await expect(first).resolves.toMatchObject({ status: 'written' })
  })
})
