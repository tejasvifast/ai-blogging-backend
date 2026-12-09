import { Router } from 'express'
import { asyncHandler } from '../../utils/asyncHandler'
import { validate } from '../../middleware/validate.middleware'
import { requireAuth, requireRole } from '../../middleware/auth.middleware'
import { aiGenerateLimiter } from '../../middleware/rateLimit.middleware'
import * as controller from './campaigns.controller'
import {
  createCampaignSchema,
  scheduleCampaignSchema,
  updateItemSchema,
  campaignIdParamSchema,
  itemParamSchema,
} from './campaigns.validator'

// ── Admin → /admin/campaigns ───────────────────────────────────
export const adminCampaignRouter = Router()

adminCampaignRouter.use(requireAuth, requireRole('ADMIN', 'EDITOR'))

/** @route GET /admin/campaigns */
adminCampaignRouter.get('/', asyncHandler(controller.list))

/** @route POST /admin/campaigns — create + queue trend research */
adminCampaignRouter.post(
  '/',
  aiGenerateLimiter,
  validate({ body: createCampaignSchema }),
  asyncHandler(controller.create),
)

/** @route GET /admin/campaigns/:id — campaign + items (poll while RESEARCHING) */
adminCampaignRouter.get(
  '/:id',
  validate({ params: campaignIdParamSchema }),
  asyncHandler(controller.get),
)

/** @route DELETE /admin/campaigns/:id (ADMIN) */
adminCampaignRouter.delete(
  '/:id',
  requireRole('ADMIN'),
  validate({ params: campaignIdParamSchema }),
  asyncHandler(controller.remove),
)

/** @route PATCH /admin/campaigns/:id/items/:itemId — edit an idea (READY only) */
adminCampaignRouter.patch(
  '/:id/items/:itemId',
  validate({ params: itemParamSchema, body: updateItemSchema }),
  asyncHandler(controller.updateItem),
)

/** @route DELETE /admin/campaigns/:id/items/:itemId — drop an idea (READY only) */
adminCampaignRouter.delete(
  '/:id/items/:itemId',
  validate({ params: itemParamSchema }),
  asyncHandler(controller.deleteItem),
)

/** @route POST /admin/campaigns/:id/items/:itemId/regenerate — swap for a new idea */
adminCampaignRouter.post(
  '/:id/items/:itemId/regenerate',
  aiGenerateLimiter,
  validate({ params: itemParamSchema }),
  asyncHandler(controller.regenerateItem),
)

/** @route POST /admin/campaigns/:id/schedule — assign slots + queue generation */
adminCampaignRouter.post(
  '/:id/schedule',
  validate({ params: campaignIdParamSchema, body: scheduleCampaignSchema }),
  asyncHandler(controller.schedule),
)

/** @route POST /admin/campaigns/:id/cancel */
adminCampaignRouter.post(
  '/:id/cancel',
  validate({ params: campaignIdParamSchema }),
  asyncHandler(controller.cancel),
)
