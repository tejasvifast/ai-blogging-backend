import type { Request, Response } from 'express'
import { sendSuccess, sendNoContent } from '../../utils/apiResponse'
import { UnauthorizedError } from '../../utils/errors'
import * as service from './campaigns.service'

export async function list(_req: Request, res: Response): Promise<void> {
  sendSuccess(res, await service.listCampaigns())
}

export async function get(req: Request, res: Response): Promise<void> {
  sendSuccess(res, await service.getCampaign(req.params.id as string))
}

/** Creates the campaign and queues research; poll GET /admin/campaigns/:id. */
export async function create(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError('Authentication required')
  const campaign = await service.createCampaign(req.body, req.user.id)
  sendSuccess(res, { id: campaign.id, status: campaign.status }, 202)
}

export async function updateItem(req: Request, res: Response): Promise<void> {
  const item = await service.updateItem(
    req.params.id as string,
    req.params.itemId as string,
    req.body,
  )
  sendSuccess(res, item)
}

export async function deleteItem(req: Request, res: Response): Promise<void> {
  await service.deleteItem(req.params.id as string, req.params.itemId as string)
  sendNoContent(res)
}

export async function regenerateItem(req: Request, res: Response): Promise<void> {
  const item = await service.regenerateItem(req.params.id as string, req.params.itemId as string)
  sendSuccess(res, item)
}

export async function schedule(req: Request, res: Response): Promise<void> {
  sendSuccess(res, await service.scheduleCampaign(req.params.id as string, req.body))
}

export async function cancel(req: Request, res: Response): Promise<void> {
  sendSuccess(res, await service.cancelCampaign(req.params.id as string))
}

export async function remove(req: Request, res: Response): Promise<void> {
  await service.deleteCampaign(req.params.id as string)
  sendNoContent(res)
}
