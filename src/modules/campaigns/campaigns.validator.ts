import { z } from 'zod'

const cuid = z.string().cuid()
const timeSlot = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24h)')
const timeSlots = z
  .array(timeSlot)
  .min(1)
  .max(8)
  .refine((s) => new Set(s).size === s.length, 'Time slots must be unique')

export const createCampaignSchema = z
  .object({
  seedTopic: z.string().min(3, 'Topic must be at least 3 characters').max(200).trim().optional(),
  researchMode: z.enum(['WEB_SEARCH', 'GOOGLE_TRENDS', 'MANUAL']),
  /** MANUAL mode: the admin's own topics, one post each. */
  topics: z
    .array(z.string().trim().min(5, 'Each topic needs at least 5 characters').max(200))
    .min(1)
    .max(40)
    .optional(),
  days: z.number().int().min(1).max(30).optional(),
  postsPerDay: z.number().int().min(1).max(8).default(4),
  geo: z
    .string()
    .regex(/^[A-Za-z]{2}$/, 'Use a 2-letter country code')
    .transform((g) => g.toUpperCase())
    .default('US'),
  categoryId: cuid,
  tagIds: z.array(cuid).max(20).optional(),
  provider: z.enum(['anthropic', 'openai', 'local']).optional(),
  contentModel: z.string().min(1).max(60).optional(),
  timeSlots: timeSlots.optional(),
  timezone: z.string().min(1).max(60).optional(),
})
  .superRefine((b, ctx) => {
    if (b.researchMode === 'MANUAL') {
      if (!b.topics?.length) ctx.addIssue({ code: 'custom', path: ['topics'], message: 'Add at least one topic' })
      return
    }
    if (!b.seedTopic) ctx.addIssue({ code: 'custom', path: ['seedTopic'], message: 'Enter a topic' })
    if (!b.days) ctx.addIssue({ code: 'custom', path: ['days'], message: 'Pick the number of days' })
  })

export const scheduleCampaignSchema = z.object({
  timeSlots,
  timezone: z.string().min(1).max(60).default('Asia/Kolkata'),
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
    .optional(),
})

export const updateItemSchema = z
  .object({
    title: z.string().min(5).max(200).trim().optional(),
    angle: z.string().min(5).max(2000).trim().optional(),
  })
  .refine((b) => b.title !== undefined || b.angle !== undefined, 'Nothing to update')

export const campaignIdParamSchema = z.object({ id: cuid })
export const itemParamSchema = z.object({ id: cuid, itemId: cuid })

export type CreateCampaignBody = z.infer<typeof createCampaignSchema>
export type ScheduleCampaignBody = z.infer<typeof scheduleCampaignSchema>
