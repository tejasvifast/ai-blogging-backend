import type { Request, Response } from 'express'
import { sendSuccess } from '../../utils/apiResponse'
import * as service from './contact.service'

/** @route POST /contact — always the same reply, so bots can't probe the honeypot. */
export async function send(req: Request, res: Response): Promise<void> {
  await service.sendContactMessage(req.body)
  sendSuccess(res, { message: "Thanks — your message has been sent. We'll reply by email." })
}
