import {
  CampaignItemStatus,
  CampaignStatus,
  PostStatus,
  type Prisma,
  ResearchMode,
} from '@prisma/client'
import { prisma } from '../../config/database'
import { logger } from '../../config/logger'
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors'
import { postGenerationQueue, schedulerQueue, JOB_CAMPAIGN_RESEARCH } from '../../queues'
import type { AIProviderName } from '../ai/providers/types'
import { researchTopics } from './research/research.service'
import { computeSlotTimes, isValidTimezone } from './schedule'

/** Generate each post this long before its slot so it's ready on time. */
const GENERATION_LEAD_MS = 60 * 60 * 1000

const itemJobId = (itemId: string) => `campaign-item-${itemId}`

export interface CreateCampaignInput {
  seedTopic?: string | undefined
  researchMode: ResearchMode
  topics?: string[] | undefined
  days?: number | undefined
  postsPerDay: number
  geo: string
  categoryId: string
  tagIds?: string[] | undefined
  provider?: AIProviderName | undefined
  contentModel?: string | undefined
  timeSlots?: string[] | undefined
  timezone?: string | undefined
}

export interface ScheduleCampaignInput {
  timeSlots: string[]
  timezone: string
  startDate?: string | undefined
}

// ── Reads ──────────────────────────────────────────────────────

export async function listCampaigns() {
  const campaigns = await prisma.topicCampaign.findMany({
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: { _count: { select: { items: true } } },
  })
  return campaigns.map(({ _count, ...c }) => ({ ...c, itemCount: _count.items }))
}

/** Campaign + items, each joined with its generated post's live status. */
export async function getCampaign(id: string) {
  const campaign = await prisma.topicCampaign.findUnique({
    where: { id },
    include: { items: { orderBy: { position: 'asc' } } },
  })
  if (!campaign) throw new NotFoundError('Campaign not found')

  const postIds = campaign.items.map((i) => i.postId).filter((p): p is string => Boolean(p))
  const posts = postIds.length
    ? await prisma.post.findMany({
        where: { id: { in: postIds } },
        select: { id: true, slug: true, status: true, publishedAt: true, scheduledFor: true },
      })
    : []
  const byId = new Map(posts.map((p) => [p.id, p]))

  return {
    ...campaign,
    items: campaign.items.map((item) => {
      const post = item.postId ? (byId.get(item.postId) ?? null) : null
      // The 5-minute publisher flips the post, not the item — reflect it here.
      // An editor may also have approved an AWAITING_APPROVAL item since.
      const pending = item.status === CampaignItemStatus.SCHEDULED || item.status === CampaignItemStatus.AWAITING_APPROVAL
      const status =
        pending && post?.status === PostStatus.PUBLISHED
          ? CampaignItemStatus.PUBLISHED
          : pending && post?.status === PostStatus.SCHEDULED
            ? CampaignItemStatus.SCHEDULED
            : item.status
      return { ...item, status, post }
    }),
  }
}

// ── Create + research ─────────────────────────────────────────

export async function createCampaign(input: CreateCampaignInput, authorId: string) {
  const category = await prisma.category.findUnique({
    where: { id: input.categoryId },
    select: { id: true },
  })
  if (!category) throw new NotFoundError('Category not found')
  if (input.timezone && !isValidTimezone(input.timezone)) {
    throw new BadRequestError(`Unknown timezone "${input.timezone}"`)
  }

  if (input.researchMode === ResearchMode.MANUAL) return createManualCampaign(input, authorId)

  const campaign = await prisma.topicCampaign.create({
    data: {
      seedTopic: input.seedTopic ?? '',
      researchMode: input.researchMode,
      days: input.days ?? 1,
      postsPerDay: input.postsPerDay,
      geo: input.geo,
      categoryId: input.categoryId,
      tagIds: input.tagIds ?? [],
      provider: input.provider ?? null,
      contentModel: input.contentModel ?? null,
      authorId,
      ...(input.timeSlots ? { timeSlots: input.timeSlots } : {}),
      ...(input.timezone ? { timezone: input.timezone } : {}),
    },
  })

  // Research runs in the worker — it can take a minute with web search.
  await schedulerQueue.add(
    JOB_CAMPAIGN_RESEARCH,
    { campaignId: campaign.id },
    { jobId: `campaign-research-${campaign.id}`, attempts: 1 },
  )
  return campaign
}

/** Spread manual topics over the day: 09:00, 11:00, … (max 8 slots). */
export function manualSlots(count: number): string[] {
  return Array.from({ length: Math.min(Math.max(count, 1), 8) }, (_, i) =>
    `${String(9 + i * 2).padStart(2, '0')}:00`,
  )
}

/**
 * MANUAL mode: the admin brings the topics, so skip research — items are
 * created straight away and the campaign opens in READY for scheduling.
 */
async function createManualCampaign(input: CreateCampaignInput, authorId: string) {
  const seen = new Set<string>()
  const topics = (input.topics ?? []).filter((t) => {
    const key = t.trim().toLowerCase()
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
  if (topics.length === 0) throw new BadRequestError('Add at least one topic')

  const timeSlots = input.timeSlots ?? manualSlots(topics.length)
  return prisma.topicCampaign.create({
    data: {
      seedTopic: input.seedTopic ?? `Your topics (${topics.length})`,
      researchMode: ResearchMode.MANUAL,
      days: Math.ceil(topics.length / timeSlots.length),
      postsPerDay: timeSlots.length,
      timeSlots,
      geo: input.geo,
      categoryId: input.categoryId,
      tagIds: input.tagIds ?? [],
      provider: input.provider ?? null,
      contentModel: input.contentModel ?? null,
      status: CampaignStatus.READY,
      authorId,
      ...(input.timezone ? { timezone: input.timezone } : {}),
      items: {
        create: topics.map((title, position) => ({ position, title, angle: '', sources: [] })),
      },
    },
  })
}

/** Worker entry point for JOB_CAMPAIGN_RESEARCH. Never throws (no paid retries). */
export async function runCampaignResearch(campaignId: string): Promise<{ items: number }> {
  const campaign = await prisma.topicCampaign.findUnique({ where: { id: campaignId } })
  if (!campaign || campaign.status !== CampaignStatus.RESEARCHING) return { items: 0 }

  try {
    const result = await researchTopics({
      mode: campaign.researchMode,
      seedTopic: campaign.seedTopic,
      count: campaign.days * campaign.postsPerDay,
      geo: campaign.geo,
      ...(campaign.provider ? { provider: campaign.provider as AIProviderName } : {}),
    })
    if (result.topics.length === 0) throw new Error('Research found no usable ideas — try another topic')

    await prisma.$transaction([
      prisma.campaignItem.createMany({
        data: result.topics.map((t, i) => ({
          campaignId,
          position: i,
          title: t.title,
          angle: t.angle,
          whyTrending: t.whyTrending ?? null,
          sources: t.sources as unknown as Prisma.InputJsonValue,
        })),
      }),
      prisma.topicCampaign.update({
        where: { id: campaignId },
        data: {
          status: CampaignStatus.READY,
          error: null,
          researchMeta: result.meta as Prisma.InputJsonValue,
        },
      }),
    ])
    logger.info('campaign research done', { campaignId, items: result.topics.length })
    return { items: result.topics.length }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('campaign research failed', { campaignId, error: message })
    await prisma.topicCampaign.update({
      where: { id: campaignId },
      data: { status: CampaignStatus.FAILED, error: message },
    })
    return { items: 0 }
  }
}

// ── Review (READY only) ───────────────────────────────────────

async function requireReady(id: string) {
  const campaign = await prisma.topicCampaign.findUnique({ where: { id } })
  if (!campaign) throw new NotFoundError('Campaign not found')
  if (campaign.status !== CampaignStatus.READY) {
    throw new ConflictError('Ideas can only be changed before the campaign is scheduled')
  }
  return campaign
}

async function requireItem(campaignId: string, itemId: string) {
  const item = await prisma.campaignItem.findFirst({ where: { id: itemId, campaignId } })
  if (!item) throw new NotFoundError('Campaign item not found')
  return item
}

export async function updateItem(
  campaignId: string,
  itemId: string,
  data: { title?: string | undefined; angle?: string | undefined },
) {
  await requireReady(campaignId)
  await requireItem(campaignId, itemId)
  return prisma.campaignItem.update({
    where: { id: itemId },
    data: {
      ...(data.title !== undefined ? { title: data.title } : {}),
      ...(data.angle !== undefined ? { angle: data.angle } : {}),
    },
  })
}

export async function deleteItem(campaignId: string, itemId: string): Promise<void> {
  await requireReady(campaignId)
  await requireItem(campaignId, itemId)
  await prisma.campaignItem.delete({ where: { id: itemId } })
}

/** Swap one idea for a fresh one from the same research mode. */
export async function regenerateItem(campaignId: string, itemId: string) {
  const campaign = await requireReady(campaignId)
  await requireItem(campaignId, itemId)
  if (campaign.researchMode === ResearchMode.MANUAL) {
    throw new BadRequestError('These are your own topics — edit the topic instead')
  }
  const siblings = await prisma.campaignItem.findMany({
    where: { campaignId },
    select: { title: true },
  })

  const result = await researchTopics({
    mode: campaign.researchMode,
    seedTopic: campaign.seedTopic,
    count: 1,
    geo: campaign.geo,
    alsoExclude: siblings.map((s) => s.title),
    ...(campaign.provider ? { provider: campaign.provider as AIProviderName } : {}),
  })
  const fresh = result.topics[0]
  if (!fresh) throw new ConflictError('Could not find a new unique idea — edit this one instead')

  return prisma.campaignItem.update({
    where: { id: itemId },
    data: {
      title: fresh.title,
      angle: fresh.angle,
      whyTrending: fresh.whyTrending ?? null,
      sources: fresh.sources as unknown as Prisma.InputJsonValue,
    },
  })
}

// ── Schedule / cancel ─────────────────────────────────────────

export async function scheduleCampaign(id: string, input: ScheduleCampaignInput) {
  const campaign = await requireReady(id)
  if (!isValidTimezone(input.timezone)) throw new BadRequestError(`Unknown timezone "${input.timezone}"`)

  const items = await prisma.campaignItem.findMany({
    where: { campaignId: id },
    orderBy: { position: 'asc' },
  })
  if (items.length === 0) throw new BadRequestError('Campaign has no ideas to schedule')

  let slots: Date[]
  try {
    slots = computeSlotTimes({
      count: items.length,
      timeSlots: input.timeSlots,
      timezone: input.timezone,
      startDate: input.startDate,
    })
  } catch (err) {
    throw new BadRequestError(err instanceof Error ? err.message : String(err))
  }

  // Persist slots first so the worker always finds an item it can fill.
  await prisma.$transaction([
    ...items.map((item, i) =>
      prisma.campaignItem.update({
        where: { id: item.id },
        data: { slotAt: slots[i] ?? null, status: CampaignItemStatus.PENDING, error: null },
      }),
    ),
    prisma.topicCampaign.update({
      where: { id },
      data: {
        status: CampaignStatus.SCHEDULED,
        timeSlots: input.timeSlots,
        timezone: input.timezone,
        startDate: input.startDate ?? null,
        postsPerDay: input.timeSlots.length,
      },
    }),
  ])

  const now = Date.now()
  await postGenerationQueue.addBulk(
    items.map((item, i) => {
      const slotAt = slots[i] as Date
      return {
        name: 'generate-post',
        data: {
          topic: item.title,
          angle: item.angle,
          categoryId: campaign.categoryId,
          authorId: campaign.authorId,
          ...(campaign.tagIds.length ? { tagIds: campaign.tagIds } : {}),
          ...(campaign.provider ? { provider: campaign.provider as AIProviderName } : {}),
          ...(campaign.contentModel ? { contentModel: campaign.contentModel } : {}),
          scheduledFor: slotAt.toISOString(),
          campaignItemId: item.id,
          source: 'campaign' as const,
        },
        opts: {
          jobId: itemJobId(item.id),
          delay: Math.max(0, slotAt.getTime() - GENERATION_LEAD_MS - now),
        },
      }
    }),
  )

  logger.info('campaign scheduled', { campaignId: id, items: items.length })
  return getCampaign(id)
}

/**
 * Stop a campaign: drop queued generations, cancel unfinished items and pull
 * back generated-but-not-yet-live posts to DRAFT. Live posts stay live.
 */
export async function cancelCampaign(id: string) {
  const campaign = await prisma.topicCampaign.findUnique({
    where: { id },
    include: { items: true },
  })
  if (!campaign) throw new NotFoundError('Campaign not found')
  if (campaign.status === CampaignStatus.CANCELLED) return getCampaign(id)

  for (const item of campaign.items) {
    if (item.status !== CampaignItemStatus.PENDING) continue
    const job = await postGenerationQueue.getJob(itemJobId(item.id))
    // An active job can't be removed; the worker re-checks the item status.
    await job?.remove().catch(() => undefined)
  }

  const scheduledPostIds = campaign.items
    .filter((i) => i.status === CampaignItemStatus.SCHEDULED && i.postId)
    .map((i) => i.postId as string)

  await prisma.$transaction([
    prisma.campaignItem.updateMany({
      where: {
        campaignId: id,
        status: { in: [CampaignItemStatus.PENDING, CampaignItemStatus.GENERATING] },
      },
      data: { status: CampaignItemStatus.CANCELLED },
    }),
    prisma.post.updateMany({
      where: { id: { in: scheduledPostIds }, status: PostStatus.SCHEDULED },
      data: { status: PostStatus.DRAFT, scheduledFor: null },
    }),
    prisma.topicCampaign.update({ where: { id }, data: { status: CampaignStatus.CANCELLED } }),
  ])
  return getCampaign(id)
}

export async function deleteCampaign(id: string): Promise<void> {
  const campaign = await prisma.topicCampaign.findUnique({ where: { id }, select: { status: true } })
  if (!campaign) throw new NotFoundError('Campaign not found')
  if (campaign.status === CampaignStatus.SCHEDULED) await cancelCampaign(id)
  await prisma.topicCampaign.delete({ where: { id } })
}

// ── Worker hooks ──────────────────────────────────────────────

/** Claim an item for generation. False → cancelled/removed, so skip the job. */
export async function markItemGenerating(itemId: string): Promise<boolean> {
  const res = await prisma.campaignItem.updateMany({
    where: {
      id: itemId,
      status: { in: [CampaignItemStatus.PENDING, CampaignItemStatus.GENERATING] },
      campaign: { status: CampaignStatus.SCHEDULED },
    },
    data: { status: CampaignItemStatus.GENERATING },
  })
  return res.count > 0
}

export async function markItemGenerated(itemId: string, postId: string, postStatus: string) {
  const item = await prisma.campaignItem.update({
    where: { id: itemId },
    data: {
      postId,
      error: null,
      status:
        postStatus === PostStatus.PUBLISHED
          ? CampaignItemStatus.PUBLISHED
          : postStatus === PostStatus.SCHEDULED
            ? CampaignItemStatus.SCHEDULED
            : CampaignItemStatus.AWAITING_APPROVAL,
    },
  })
  await maybeCompleteCampaign(item.campaignId)
}

/** Called once retries are exhausted. */
export async function markItemFailed(itemId: string, error: string) {
  const item = await prisma.campaignItem.update({
    where: { id: itemId },
    data: { status: CampaignItemStatus.FAILED, error },
  })
  await maybeCompleteCampaign(item.campaignId)
}

async function maybeCompleteCampaign(campaignId: string) {
  const open = await prisma.campaignItem.count({
    where: {
      campaignId,
      status: { in: [CampaignItemStatus.PENDING, CampaignItemStatus.GENERATING] },
    },
  })
  if (open > 0) return
  await prisma.topicCampaign.updateMany({
    where: { id: campaignId, status: CampaignStatus.SCHEDULED },
    data: { status: CampaignStatus.COMPLETED },
  })
}
