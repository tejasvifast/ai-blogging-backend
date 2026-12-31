import { redis } from '../../config/redis'

/**
 * When the next SCHEDULED post is due, cached in Redis so the 5-minute publish job can skip the
 * database until then. Neon suspends its compute after 5 idle minutes; a query every 5 minutes
 * kept it awake around the clock and used up the free plan's monthly compute (31 Dec 2026).
 * Any post write that touches status or scheduledFor clears it (config/database.ts).
 */
const KEY = 'publish-scheduled:next-due'
/** Re-read the database at least this often, in case a change was missed. */
export const NEXT_DUE_TTL_MS = 3 * 3600e3

/** The cached next due time, 'none' when nothing is scheduled, or null when unknown (ask the database). */
export async function cachedNextDue(): Promise<Date | 'none' | null> {
  const value = await redis.get(KEY).catch(() => null)
  if (value === null) return null
  if (value === 'none') return 'none'
  const ms = Number(value)
  return Number.isFinite(ms) ? new Date(ms) : null
}

export async function rememberNextDue(next: Date | null): Promise<void> {
  await redis.set(KEY, next ? String(next.getTime()) : 'none', 'PX', NEXT_DUE_TTL_MS).catch(() => undefined)
}

export async function forgetNextDue(): Promise<void> {
  await redis.del(KEY).catch(() => undefined)
}
