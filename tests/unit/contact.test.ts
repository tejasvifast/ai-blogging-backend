jest.mock('../../src/utils/email', () => ({ sendEmail: jest.fn() }))
jest.mock('../../src/config/env', () => ({
  env: { CONTACT_EMAIL: 'hello@techsahi.com', FROM_EMAIL: 'noreply@techsahi.com' },
}))

import { sendEmail } from '../../src/utils/email'
import { sendContactMessage } from '../../src/modules/contact/contact.service'
import { contactSchema } from '../../src/modules/contact/contact.validator'

const send = sendEmail as jest.Mock
const valid = contactSchema.parse({
  name: 'Ana <script>',
  email: 'ANA@Example.com ',
  message: 'Hello, I found a typo in your quantum article.',
})

describe('contact form', () => {
  it('validates and normalises input', () => {
    expect(valid.email).toBe('ana@example.com')
    expect(contactSchema.safeParse({ name: 'A', email: 'x', message: 'short' }).success).toBe(false)
  })

  it('emails the inbox with Reply-To the visitor and escaped HTML', async () => {
    send.mockResolvedValue(true)
    await expect(sendContactMessage(valid)).resolves.toEqual({ delivered: true })
    const mail = send.mock.calls[0][0]
    expect(mail.to).toBe('hello@techsahi.com')
    expect(mail.replyTo).toBe('Ana script <ana@example.com>')
    expect(mail.html).toContain('Ana &lt;script&gt;')
  })

  it('drops honeypot submissions silently', async () => {
    await expect(sendContactMessage({ ...valid, website: 'http://spam' })).resolves.toEqual({ delivered: false })
    expect(send).not.toHaveBeenCalled()
  })

  it('reports a failure when email cannot be sent', async () => {
    send.mockResolvedValue(false)
    await expect(sendContactMessage(valid)).rejects.toThrow(/Could not send/)
  })
})
