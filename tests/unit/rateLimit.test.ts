import { env } from '../../src/config/env'
import { isInternalRequest } from '../../src/middleware/rateLimit.middleware'

const req = (key?: string) => ({ get: (name: string) => (name === 'x-internal-key' ? key : undefined) })

describe('isInternalRequest', () => {
  it('accepts the shared revalidate secret', () => {
    expect(isInternalRequest(req(env.REVALIDATE_SECRET) as never)).toBe(true)
  })

  it('rejects a missing or wrong key', () => {
    expect(isInternalRequest(req() as never)).toBe(false)
    expect(isInternalRequest(req('nope') as never)).toBe(false)
    expect(isInternalRequest(req(`${env.REVALIDATE_SECRET}x`) as never)).toBe(false)
  })
})
