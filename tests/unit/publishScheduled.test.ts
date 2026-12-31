const store = new Map<string, string>()
jest.mock('../../src/config/redis', () => ({
  redis: {
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => void store.set(k, v)),
    del: jest.fn(async (k: string) => void store.delete(k)),
  },
}))
const findMany = jest.fn()
const findFirst = jest.fn()
const updateMany = jest.fn()
jest.mock('../../src/config/database', () => ({ prisma: { post: { findMany, findFirst, updateMany } } }))
jest.mock('../../src/modules/revalidation/revalidation.service', () => ({
  triggerRevalidation: jest.fn(async () => undefined),
  postPaths: (slug: string) => [`/blog/${slug}`],
}))

import { runPublishScheduled } from '../../src/modules/scheduler/jobs/publishScheduled.job'
import { forgetNextDue } from '../../src/modules/scheduler/nextDue'

const inAnHour = () => new Date(Date.now() + 3600e3)

describe('publish-scheduled skips the database until a post is due', () => {
  beforeEach(() => store.clear())

  it('reads the database when nothing is cached, then caches the next due time', async () => {
    findMany.mockResolvedValueOnce([])
    findFirst.mockResolvedValueOnce({ scheduledFor: inAnHour() })
    await expect(runPublishScheduled()).resolves.toEqual({ published: 0, heldAsDraft: 0 })
    expect(findMany).toHaveBeenCalledTimes(1)

    await expect(runPublishScheduled()).resolves.toMatchObject({ skipped: true })
    expect(findMany).toHaveBeenCalledTimes(1)
  })

  it('caches "nothing scheduled" too, and re-reads once a post write clears the cache', async () => {
    findMany.mockResolvedValue([])
    findFirst.mockResolvedValueOnce(null)
    await runPublishScheduled()
    await expect(runPublishScheduled()).resolves.toMatchObject({ skipped: true })
    expect(findMany).toHaveBeenCalledTimes(1)

    await forgetNextDue()
    findFirst.mockResolvedValueOnce(null)
    await runPublishScheduled()
    expect(findMany).toHaveBeenCalledTimes(2)
  })

  it('reads the database once the cached time has passed, and publishes', async () => {
    store.set('publish-scheduled:next-due', String(Date.now() - 1000))
    findMany.mockResolvedValueOnce([{ id: 'p1', slug: 'live', isAIGenerated: false, content: 'x', category: null }])
    findFirst.mockResolvedValueOnce(null)
    await expect(runPublishScheduled()).resolves.toEqual({ published: 1, heldAsDraft: 0 })
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'PUBLISHED' }) }))
    expect(store.get('publish-scheduled:next-due')).toBe('none')
  })
})
