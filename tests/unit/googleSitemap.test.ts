jest.mock('../../src/config/env', () => ({
  env: {
    FRONTEND_URL: 'https://techsahi.com',
    GSC_SITE_URL: 'sc-domain:techsahi.com',
    GA4_CREDENTIALS_BASE64: 'x',
  },
}))
jest.mock('../../src/config/redis', () => ({ redis: { set: jest.fn() } }))
jest.mock('../../src/modules/analytics/searchConsole', () => ({
  isSearchConsoleConfigured: jest.fn(() => true),
  submitSitemap: jest.fn(async () => undefined),
}))

import { env } from '../../src/config/env'
import { redis } from '../../src/config/redis'
import { isSearchConsoleConfigured, submitSitemap } from '../../src/modules/analytics/searchConsole'
import { notifyGoogle } from '../../src/modules/seo/googleSitemap'

const set = redis.set as jest.Mock
const submit = submitSitemap as jest.Mock
const configured = isSearchConsoleConfigured as jest.Mock
const postPaths = ['/', '/blog', '/blog/new-post']

describe('notifyGoogle', () => {
  beforeEach(() => {
    configured.mockReturnValue(true)
    ;(env as { FRONTEND_URL: string }).FRONTEND_URL = 'https://techsahi.com'
  })

  it('re-submits the sitemap once per throttle window', async () => {
    set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null)
    await notifyGoogle(postPaths)
    await notifyGoogle(postPaths)
    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit).toHaveBeenCalledWith('https://techsahi.com/sitemap.xml')
    expect(set).toHaveBeenCalledWith('seo:gsc-sitemap', '1', 'EX', 1800, 'NX')
  })

  it('skips when no post page changed', async () => {
    await notifyGoogle(['/', '/blog', '/category/gadgets'])
    expect(set).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
  })

  it('skips on localhost and when Search Console is not configured', async () => {
    ;(env as { FRONTEND_URL: string }).FRONTEND_URL = 'http://localhost:3000'
    await notifyGoogle(postPaths)
    ;(env as { FRONTEND_URL: string }).FRONTEND_URL = 'https://techsahi.com'
    configured.mockReturnValue(false)
    await notifyGoogle(postPaths)
    expect(submit).not.toHaveBeenCalled()
  })

  it('never throws when Google or Redis fails', async () => {
    set.mockResolvedValueOnce('OK')
    submit.mockRejectedValueOnce(new Error('403 forbidden'))
    await expect(notifyGoogle(postPaths)).resolves.toBeUndefined()
    set.mockRejectedValueOnce(new Error('redis down'))
    await expect(notifyGoogle(postPaths)).resolves.toBeUndefined()
  })
})
