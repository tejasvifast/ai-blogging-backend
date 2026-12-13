import { z } from 'zod'

export const gaRanges = ['7d', '28d', '90d'] as const

export const gaQuerySchema = z.object({
  range: z.enum(gaRanges).default('28d'),
})

export type GaRange = (typeof gaRanges)[number]
