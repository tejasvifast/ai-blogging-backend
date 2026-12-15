import rateLimit, { type Options, type RateLimitRequestHandler } from 'express-rate-limit'
import { RedisStore } from 'rate-limit-redis'
import { timingSafeEqual } from 'node:crypto'
import type { Request } from 'express'
import { redis } from '../config/redis'
import { env, isProd, isTest } from '../config/env'
import { TooManyRequestsError } from '../utils/errors'

/**
 * Build a limiter backed by Redis so limits are shared across all instances
 * (critical on a horizontally-scaled deploy). In tests we skip Redis and use
 * the in-memory store so specs don't need a live server.
 */
const isLoopback = (ip?: string): boolean =>
  ip === '::1' || ip === '127.0.0.1' || ip === '::ffff:127.0.0.1'

/**
 * The Next.js server sends `x-internal-key: REVALIDATE_SECRET` on its SSR
 * fetches. Without this every visitor's page render would share the frontend
 * server's single IP budget.
 */
export function isInternalRequest(req: Pick<Request, 'get'>): boolean {
  const key = req.get('x-internal-key')
  if (!key) return false
  const a = Buffer.from(key)
  const b = Buffer.from(env.REVALIDATE_SECRET)
  return a.length === b.length && timingSafeEqual(a, b)
}

function makeLimiter(opts: {
  windowMs: number
  max: number
  prefix: string
  byUser?: boolean
  skipLoopbackInDev?: boolean
  skipInternal?: boolean
}): RateLimitRequestHandler {
  const config: Partial<Options> = {
    windowMs: opts.windowMs,
    max: opts.max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // Key on the authenticated user when available, else the client IP.
    keyGenerator: (req: Request) => {
      if (opts.byUser && req.user?.id) return `u:${req.user.id}`
      return `ip:${req.ip ?? 'unknown'}`
    },
    // Locally the browser and Next.js SSR all arrive from ::1, so one admin
    // session with polling burns the whole IP budget.
    skip: (req: Request) =>
      (opts.skipInternal === true && isInternalRequest(req)) ||
      (opts.skipLoopbackInDev === true && !isProd && isLoopback(req.ip)),
    handler: (_req, _res, next) => {
      next(new TooManyRequestsError())
    },
  }

  if (!isTest) {
    config.store = new RedisStore({
      // rate-limit-redis talks to ioredis via .call(); the first arg is the
      // command name, so pass it explicitly to satisfy call()'s signature.
      sendCommand: (...args: string[]) =>
        redis.call(args[0] as string, ...args.slice(1)) as Promise<never>,
      prefix: `rl:${opts.prefix}:`,
    })
  }

  return rateLimit(config)
}

/** /auth/* — 5 requests / minute (brute-force protection). */
export const authLimiter = makeLimiter({
  windowMs: 60 * 1000,
  max: 5,
  prefix: 'auth',
})

/** POST /contact — 5 messages / hour per IP (spam guard). */
export const contactLimiter = makeLimiter({
  windowMs: 60 * 60 * 1000,
  max: 5,
  prefix: 'contact',
})

/** POST /newsletter/subscribe — 10 / 15 minutes per IP, separate from sign-in. */
export const newsletterLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  prefix: 'newsletter',
})

/** /admin/ai/generate — 10 requests / hour (AI spend guard), keyed per user. */
export const aiGenerateLimiter = makeLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  prefix: 'ai',
  byUser: true,
})

/** Global fallback — 300 requests / 15 minutes per IP (localhost exempt in dev). */
export const generalLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 300,
  prefix: 'general',
  skipLoopbackInDev: true,
  skipInternal: true,
})
