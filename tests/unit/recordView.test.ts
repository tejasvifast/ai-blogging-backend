jest.mock('../../src/config/database', () => ({
  prisma: { post: { findFirst: jest.fn() }, $queryRaw: jest.fn() },
}))
jest.mock('../../src/config/redis', () => ({ redis: { set: jest.fn() } }))

import { prisma } from '../../src/config/database'
import { redis } from '../../src/config/redis'
import { recordView } from '../../src/modules/posts/posts.service'

const findFirst = prisma.post.findFirst as jest.Mock
// The increment is raw SQL so it doesn't bump updatedAt (sitemap lastmod).
const update = prisma.$queryRaw as unknown as jest.Mock
const set = redis.set as jest.Mock

describe('recordView', () => {
  beforeEach(() => {
    findFirst.mockResolvedValue({ id: 'p1', views: 10 })
    update.mockResolvedValue([{ views: 11 }])
  })

  it('counts the first view from an IP', async () => {
    set.mockResolvedValue('OK')
    await expect(recordView('slug', '1.2.3.4')).resolves.toEqual({ views: 11 })
    expect(update).toHaveBeenCalledTimes(1)
    expect(set.mock.calls[0][0]).toMatch(/^view:p1:[0-9a-f]{32}$/)
    expect(set.mock.calls[0][0]).not.toContain('1.2.3.4')
  })

  it('does not count a repeat view within 24h', async () => {
    set.mockResolvedValue(null)
    await expect(recordView('slug', '1.2.3.4')).resolves.toEqual({ views: 10 })
    expect(update).not.toHaveBeenCalled()
  })

  it('still counts the view when Redis fails', async () => {
    set.mockRejectedValue(new Error('down'))
    await expect(recordView('slug', '1.2.3.4')).resolves.toEqual({ views: 11 })
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('404s for an unknown or unpublished post', async () => {
    findFirst.mockResolvedValue(null)
    await expect(recordView('nope', '1.2.3.4')).rejects.toThrow('Post not found')
  })
})
