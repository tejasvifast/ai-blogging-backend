import { BetaAnalyticsDataClient } from '@google-analytics/data'
import { env } from '../../config/env'
import { redis } from '../../config/redis'
import { logger } from '../../config/logger'
import { AppError } from '../../utils/errors'
import type { GaRange } from './analytics.validator'

const RANGE_DAYS: Record<GaRange, number> = { '7d': 7, '28d': 28, '90d': 90 }
const CACHE_TTL_SECONDS = 600

export interface GaOverview {
  configured: true
  range: GaRange
  generatedAt: string
  realtimeActiveUsers: number
  totals: {
    activeUsers: number
    newUsers: number
    sessions: number
    pageViews: number
    avgEngagementSeconds: number
  }
  daily: Array<{ date: string; activeUsers: number; pageViews: number }>
  topPages: Array<{ path: string; title: string; pageViews: number; activeUsers: number }>
  sources: Array<{ channel: string; sessions: number }>
  countries: Array<{ country: string; activeUsers: number }>
  devices: Array<{ device: string; activeUsers: number }>
}

export type GaOverviewResult = GaOverview | { configured: false; range: GaRange }

/** Minimal shape of a GA4 report row (the client's protobuf types are much wider). */
interface ReportLike {
  rows?: Array<{
    dimensionValues?: Array<{ value?: string | null }> | null
    metricValues?: Array<{ value?: string | null }> | null
  }> | null
}

export type Row = Record<string, string | number>

/**
 * Flatten GA4 report rows into plain objects: dimension values stay strings,
 * metric values become numbers (missing/unparseable → 0).
 */
export function mapReportRows(
  report: ReportLike | null | undefined,
  dimensions: string[],
  metrics: string[],
): Row[] {
  return (report?.rows ?? []).map((row) => {
    const out: Row = {}
    dimensions.forEach((name, i) => {
      out[name] = row.dimensionValues?.[i]?.value ?? ''
    })
    metrics.forEach((name, i) => {
      const n = Number(row.metricValues?.[i]?.value ?? 0)
      out[name] = Number.isFinite(n) ? n : 0
    })
    return out
  })
}

/** GA date dimension (YYYYMMDD) → ISO date (YYYY-MM-DD). */
function isoDate(gaDate: string): string {
  return gaDate.length === 8
    ? `${gaDate.slice(0, 4)}-${gaDate.slice(4, 6)}-${gaDate.slice(6)}`
    : gaDate
}

export function isGaConfigured(): boolean {
  return Boolean(env.GA4_PROPERTY_ID && env.GA4_CREDENTIALS_BASE64)
}

let client: BetaAnalyticsDataClient | null = null

export function getClient(): BetaAnalyticsDataClient {
  if (!client) {
    const key = JSON.parse(Buffer.from(env.GA4_CREDENTIALS_BASE64, 'base64').toString('utf8')) as {
      client_email: string
      private_key: string
    }
    client = new BetaAnalyticsDataClient({
      credentials: { client_email: key.client_email, private_key: key.private_key },
    })
  }
  return client
}

export const num = (row: Row | undefined, key: string): number => Number(row?.[key] ?? 0)
export const str = (row: Row, key: string): string => String(row[key] ?? '')

async function fetchOverview(range: GaRange): Promise<GaOverview> {
  const ga = getClient()
  const property = `properties/${env.GA4_PROPERTY_ID}`
  const dateRanges = [{ startDate: `${RANGE_DAYS[range] - 1}daysAgo`, endDate: 'today' }]
  const metric = (name: string) => ({ name })
  const dimension = (name: string) => ({ name })
  const byMetricDesc = (metricName: string) => [{ metric: { metricName }, desc: true }]

  // Public traffic only: the admin panel and login page aren't content.
  const notAdmin = {
    notExpression: {
      orGroup: {
        expressions: ['/admin', '/login'].map((value) => ({
          filter: {
            fieldName: 'pagePath',
            stringFilter: { matchType: 'BEGINS_WITH' as const, value },
          },
        })),
      },
    },
  }

  const [[batch], [devicesReport], [realtime]] = await Promise.all([
    ga.batchRunReports({
      property,
      requests: [
        {
          dateRanges,
          metrics: [
            'activeUsers',
            'newUsers',
            'sessions',
            'screenPageViews',
            'userEngagementDuration',
          ].map(metric),
        },
        {
          dateRanges,
          dimensions: [dimension('date')],
          metrics: [metric('activeUsers'), metric('screenPageViews')],
          orderBys: [{ dimension: { dimensionName: 'date' } }],
        },
        {
          dateRanges,
          dimensions: [dimension('pagePath'), dimension('pageTitle')],
          metrics: [metric('screenPageViews'), metric('activeUsers')],
          dimensionFilter: notAdmin,
          orderBys: byMetricDesc('screenPageViews'),
          limit: 10,
        },
        {
          dateRanges,
          dimensions: [dimension('sessionDefaultChannelGroup')],
          metrics: [metric('sessions')],
          orderBys: byMetricDesc('sessions'),
          limit: 8,
        },
        {
          dateRanges,
          dimensions: [dimension('country')],
          metrics: [metric('activeUsers')],
          orderBys: byMetricDesc('activeUsers'),
          limit: 8,
        },
      ],
    }),
    ga.runReport({
      property,
      dateRanges,
      dimensions: [dimension('deviceCategory')],
      metrics: [metric('activeUsers')],
      orderBys: byMetricDesc('activeUsers'),
    }),
    ga.runRealtimeReport({ property, metrics: [metric('activeUsers')] }),
  ])

  const [totalsR, dailyR, pagesR, sourcesR, countriesR] = batch.reports ?? []
  const totals = mapReportRows(
    totalsR,
    [],
    ['activeUsers', 'newUsers', 'sessions', 'screenPageViews', 'userEngagementDuration'],
  )[0]
  const activeUsers = num(totals, 'activeUsers')

  return {
    configured: true,
    range,
    generatedAt: new Date().toISOString(),
    realtimeActiveUsers: num(mapReportRows(realtime, [], ['activeUsers'])[0], 'activeUsers'),
    totals: {
      activeUsers,
      newUsers: num(totals, 'newUsers'),
      sessions: num(totals, 'sessions'),
      pageViews: num(totals, 'screenPageViews'),
      avgEngagementSeconds: activeUsers
        ? Math.round(num(totals, 'userEngagementDuration') / activeUsers)
        : 0,
    },
    daily: mapReportRows(dailyR, ['date'], ['activeUsers', 'screenPageViews']).map((r) => ({
      date: isoDate(str(r, 'date')),
      activeUsers: num(r, 'activeUsers'),
      pageViews: num(r, 'screenPageViews'),
    })),
    topPages: mapReportRows(
      pagesR,
      ['pagePath', 'pageTitle'],
      ['screenPageViews', 'activeUsers'],
    ).map((r) => ({
      path: str(r, 'pagePath'),
      title: str(r, 'pageTitle'),
      pageViews: num(r, 'screenPageViews'),
      activeUsers: num(r, 'activeUsers'),
    })),
    sources: mapReportRows(sourcesR, ['sessionDefaultChannelGroup'], ['sessions']).map((r) => ({
      channel: str(r, 'sessionDefaultChannelGroup'),
      sessions: num(r, 'sessions'),
    })),
    countries: mapReportRows(countriesR, ['country'], ['activeUsers']).map((r) => ({
      country: str(r, 'country'),
      activeUsers: num(r, 'activeUsers'),
    })),
    devices: mapReportRows(devicesReport, ['deviceCategory'], ['activeUsers']).map((r) => ({
      device: str(r, 'deviceCategory'),
      activeUsers: num(r, 'activeUsers'),
    })),
  }
}

/**
 * Website traffic overview from the GA4 Data API, cached in Redis for 10 min
 * per range to stay well inside the API quota. Returns `{ configured: false }`
 * when GA4_PROPERTY_ID / GA4_CREDENTIALS_BASE64 aren't set.
 */
export async function getGaOverview(range: GaRange): Promise<GaOverviewResult> {
  if (!isGaConfigured()) return { configured: false, range }

  const cacheKey = `ga:overview:${range}`
  try {
    const cached = await redis.get(cacheKey)
    if (cached) return JSON.parse(cached) as GaOverview
  } catch (err) {
    logger.warn('GA cache read failed', { message: (err as Error).message })
  }

  let overview: GaOverview
  try {
    overview = await fetchOverview(range)
  } catch (err) {
    const message = (err as Error).message
    logger.error('GA4 Data API request failed', { range, message })
    throw new AppError(`Google Analytics request failed: ${message}`, 502, 'GA_UPSTREAM_ERROR')
  }

  redis.set(cacheKey, JSON.stringify(overview), 'EX', CACHE_TTL_SECONDS).catch((err: Error) => {
    logger.warn('GA cache write failed', { message: err.message })
  })
  return overview
}
