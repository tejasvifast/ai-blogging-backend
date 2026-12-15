import { z } from 'zod'

export const contactSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().email().max(200),
  subject: z.string().trim().max(150).optional().default(''),
  message: z.string().trim().min(10, 'Message must be at least 10 characters').max(5000),
  // Honeypot: hidden from people, filled in by most spam bots.
  website: z.string().max(200).optional().default(''),
})

export type ContactInput = z.infer<typeof contactSchema>
