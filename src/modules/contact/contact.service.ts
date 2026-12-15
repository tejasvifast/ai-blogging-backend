import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { ServiceUnavailableError } from '../../utils/errors'
import { sendEmail } from '../../utils/email'
import type { ContactInput } from './contact.validator'

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/**
 * Deliver a contact-form message to the site inbox (CONTACT_EMAIL, else
 * FROM_EMAIL) with Reply-To set to the visitor. Honeypot hits are accepted
 * silently so bots learn nothing.
 */
export async function sendContactMessage(input: ContactInput): Promise<{ delivered: boolean }> {
  if (input.website) {
    logger.info('contact form honeypot triggered — dropped')
    return { delivered: false }
  }
  const subject = `[TechSahi contact] ${input.subject || `Message from ${input.name}`}`.slice(0, 200)
  const ok = await sendEmail({
    to: env.CONTACT_EMAIL || env.FROM_EMAIL,
    replyTo: `${input.name.replace(/[<>"]/g, '')} <${input.email}>`,
    subject,
    text: `From: ${input.name} <${input.email}>\n\n${input.message}`,
    html: `<p><strong>From:</strong> ${escapeHtml(input.name)} &lt;${escapeHtml(input.email)}&gt;</p><p style="white-space:pre-wrap">${escapeHtml(input.message)}</p>`,
  })
  if (!ok) throw new ServiceUnavailableError('Could not send your message right now. Please email us instead.')
  return { delivered: true }
}
