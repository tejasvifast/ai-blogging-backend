import type { Request, Response } from 'express'
import { sendSuccess } from '../../utils/apiResponse'
import { getGaOverview } from './analytics.service'
import type { GaRange } from './analytics.validator'
import { getAudienceInsights } from './audience.service'

/**
 * @route GET /admin/analytics/ga?range=7d|28d|90d
 * Website traffic from Google Analytics (GA4). `{ configured: false }` when
 * the GA4 env vars aren't set.
 */
export async function gaOverview(req: Request, res: Response): Promise<void> {
  const { range } = req.query as unknown as { range: GaRange }
  sendSuccess(res, await getGaOverview(range))
}

/**
 * @route GET /admin/analytics/audience
 * Posts, categories and Search Console queries that bring US/UK readers.
 */
export async function audience(_req: Request, res: Response): Promise<void> {
  sendSuccess(res, await getAudienceInsights())
}
