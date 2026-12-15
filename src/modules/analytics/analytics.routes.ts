import { Router } from 'express'
import { asyncHandler } from '../../utils/asyncHandler'
import { validate } from '../../middleware/validate.middleware'
import { requireAuth, requireRole } from '../../middleware/auth.middleware'
import * as controller from './analytics.controller'
import { gaQuerySchema } from './analytics.validator'

// ── Admin → /admin/analytics ───────────────────────────────────
export const adminAnalyticsRouter = Router()

adminAnalyticsRouter.use(requireAuth)

/** @route GET /admin/analytics/ga — website traffic from Google Analytics */
adminAnalyticsRouter.get(
  '/ga',
  requireRole('ADMIN', 'EDITOR'),
  validate({ query: gaQuerySchema }),
  asyncHandler(controller.gaOverview),
)

/** @route GET /admin/analytics/audience — which posts/searches bring US/UK readers */
adminAnalyticsRouter.get(
  '/audience',
  requireRole('ADMIN', 'EDITOR'),
  asyncHandler(controller.audience),
)
