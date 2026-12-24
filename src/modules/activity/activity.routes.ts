import { Router } from 'express'
import { asyncHandler } from '../../utils/asyncHandler'
import { requireAuth, requireRole } from '../../middleware/auth.middleware'
import * as controller from './activity.controller'

// ── Admin → /admin/activity ────────────────────────────────────
export const adminActivityRouter = Router()
adminActivityRouter.use(requireAuth, requireRole('ADMIN'))

/** @route GET /admin/activity — jobs, today's articles, publishing queue, services, worker log */
adminActivityRouter.get('/', asyncHandler(controller.get))
