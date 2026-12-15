jest.mock('../../src/config/env', () => ({
  env: { INDEXNOW_KEY: 'abc12345def67890', FRONTEND_URL: 'https://techsahi.com' },
}))

import { env } from '../../src/config/env'
import { isIndexNowEnabled, pingIndexNow, toSiteUrls } from '../../src/modules/seo/indexNow'

describe('IndexNow', () => {
  it('turns site paths into unique absolute URLs', () => {
    expect(toSiteUrls(['/', '/blog/a', '/blog/a'])).toEqual([
      'https://techsahi.com/',
      'https://techsahi.com/blog/a',
    ])
  })

  it('posts host, key, key location and URLs', async () => {
    const f = jest.fn(async () => ({ status: 202 }) as Response)
    await pingIndexNow(['https://techsahi.com/blog/a'], f as unknown as typeof fetch)
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.indexnow.org/indexnow')
    expect(JSON.parse(init.body as string)).toEqual({
      host: 'techsahi.com',
      key: 'abc12345def67890',
      keyLocation: 'https://techsahi.com/indexnow-key.txt',
      urlList: ['https://techsahi.com/blog/a'],
    })
  })

  it('never throws on network errors', async () => {
    const f = jest.fn(async () => {
      throw new Error('ECONNRESET')
    })
    await expect(pingIndexNow(['https://techsahi.com/'], f as unknown as typeof fetch)).resolves.toBeUndefined()
  })

  it('is off without a key or on localhost', async () => {
    const e = env as { INDEXNOW_KEY: string; FRONTEND_URL: string }
    e.FRONTEND_URL = 'http://localhost:3000'
    expect(isIndexNowEnabled()).toBe(false)
    e.FRONTEND_URL = 'https://techsahi.com'
    e.INDEXNOW_KEY = ''
    expect(isIndexNowEnabled()).toBe(false)
    const f = jest.fn()
    await pingIndexNow(['https://techsahi.com/'], f as unknown as typeof fetch)
    expect(f).not.toHaveBeenCalled()
  })
})
