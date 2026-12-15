import { JWT } from 'google-auth-library'
import { env } from '../../config/env'

/**
 * Search Console client. Uses the same service account as GA4
 * (GA4_CREDENTIALS_BASE64), which is an owner of the property. Reads use the
 * read-only scope; only sitemap submission uses the write scope.
 */

export interface SearchQueryRow {
  query: string
  /** ISO 3166-1 alpha-3, lower-case as Search Console returns it (usa, gbr). */
  country: string
  page: string
  impressions: number
  clicks: number
  position: number
}

export function isSearchConsoleConfigured(): boolean {
  return Boolean(env.GSC_SITE_URL && env.GA4_CREDENTIALS_BASE64)
}

const READ_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly'
const WRITE_SCOPE = 'https://www.googleapis.com/auth/webmasters'
const clients = new Map<string, JWT>()

function getClient(scope: string = READ_SCOPE): JWT {
  let client = clients.get(scope)
  if (!client) {
    const key = JSON.parse(Buffer.from(env.GA4_CREDENTIALS_BASE64, 'base64').toString('utf8')) as {
      client_email: string
      private_key: string
    }
    client = new JWT({ email: key.client_email, key: key.private_key, scopes: [scope] })
    clients.set(scope, client)
  }
  return client
}

const siteParam = () => encodeURIComponent(env.GSC_SITE_URL)

/**
 * (Re)submit a sitemap so Googlebot refetches it and finds new posts — the
 * supported replacement for Google's retired sitemap "ping" URL.
 */
export async function submitSitemap(sitemapUrl: string): Promise<void> {
  await getClient(WRITE_SCOPE).request({
    url: `https://searchconsole.googleapis.com/webmasters/v3/sites/${siteParam()}/sitemaps/${encodeURIComponent(sitemapUrl)}`,
    method: 'PUT',
  })
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10)

/** Top search queries from the given countries over the last `days` days, by impressions. */
export async function fetchSearchQueries(
  countries: string[],
  days = 90,
  rowLimit = 50,
): Promise<SearchQueryRow[]> {
  const end = new Date()
  const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000)
  const site = siteParam()
  // Filter groups only support AND, so query each country separately and merge.
  const perCountry = await Promise.all(
    countries.map(async (country) => {
      const res = await getClient().request<{
        rows?: Array<{ keys: string[]; impressions: number; clicks: number; position: number }>
      }>({
        url: `https://searchconsole.googleapis.com/webmasters/v3/sites/${site}/searchAnalytics/query`,
        method: 'POST',
        data: {
          startDate: isoDay(start),
          endDate: isoDay(end),
          dimensions: ['query', 'page'],
          dimensionFilterGroups: [
            { filters: [{ dimension: 'country', operator: 'equals', expression: country }] },
          ],
          rowLimit,
        },
      })
      return (res.data.rows ?? []).map((r) => ({
        query: r.keys[0] ?? '',
        country,
        page: r.keys[1] ?? '',
        impressions: r.impressions,
        clicks: r.clicks,
        position: Math.round(r.position * 10) / 10,
      }))
    }),
  )
  return perCountry
    .flat()
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, rowLimit)
}
