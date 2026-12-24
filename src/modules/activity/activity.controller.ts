import type { Request, Response } from 'express'
import { sendSuccess } from '../../utils/apiResponse'
import * as service from './activity.service'

export async function get(_req: Request, res: Response): Promise<void> {
  sendSuccess(res, await service.getServerActivity())
}
