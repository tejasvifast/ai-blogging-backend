import { env } from '../../src/config/env'
import {
  getGaOverview,
  isGaConfigured,
  mapReportRows,
} from '../../src/modules/analytics/analytics.service'

describe('mapReportRows', () => {
  it('keeps dimensions as strings and parses metrics as numbers', () => {
    const report = {
      rows: [
        {
          dimensionValues: [{ value: '/blog/a' }, { value: 'Post A' }],
          metricValues: [{ value: '120' }, { value: '45' }],
        },
      ],
    }
    expect(mapReportRows(report, ['pagePath', 'pageTitle'], ['views', 'users'])).toEqual([
      { pagePath: '/blog/a', pageTitle: 'Post A', views: 120, users: 45 },
    ])
  })

  it('turns missing or unparseable values into empty strings and zeros', () => {
    const report = {
      rows: [{ dimensionValues: [{ value: null }], metricValues: [{ value: 'NaN' }] }],
    }
    expect(mapReportRows(report, ['country', 'extra'], ['users', 'missing'])).toEqual([
      { country: '', extra: '', users: 0, missing: 0 },
    ])
  })

  it('returns no rows for an empty or missing report', () => {
    expect(mapReportRows(undefined, ['date'], ['users'])).toEqual([])
    expect(mapReportRows({ rows: null }, ['date'], ['users'])).toEqual([])
  })
})

describe('getGaOverview', () => {
  it('short-circuits with configured: false when GA env vars are unset', async () => {
    const saved = env.GA4_PROPERTY_ID
    ;(env as { GA4_PROPERTY_ID: string }).GA4_PROPERTY_ID = ''
    try {
      expect(isGaConfigured()).toBe(false)
      await expect(getGaOverview('7d')).resolves.toEqual({ configured: false, range: '7d' })
    } finally {
      ;(env as { GA4_PROPERTY_ID: string }).GA4_PROPERTY_ID = saved
    }
  })
})
