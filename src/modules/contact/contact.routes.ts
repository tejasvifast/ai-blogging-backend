import { Router } from 'express'
import { asyncHandler } from '../../utils/asyncHandler'
import { validate } from '../../middleware/validate.middleware'
import { contactLimiter } from '../../middleware/rateLimit.middleware'
import * as controller from './contact.controller'
import { contactSchema } from './contact.validator'

// ── Public → /contact ──────────────────────────────────────────
export const contactRouter = Router()

/** @route POST /contact — contact form (rate-limited, honeypot-protected) */
contactRouter.post(
  '/',
  contactLimiter,
  validate({ body: contactSchema }),
  asyncHandler(controller.send),
)
