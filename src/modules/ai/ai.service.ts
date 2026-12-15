import { PostStatus, type Prisma } from '@prisma/client'
import { prisma } from '../../config/database'
import { logger } from '../../config/logger'
import { NotFoundError, ServiceUnavailableError } from '../../utils/errors'
import { extractJson } from '../../utils/json'
import { sanitizeHtml } from '../../utils/sanitize'
import {
  affiliateDisclosure,
  detectMarket,
  expandBuyLinks,
  keepKnownInternalLinks,
  verifyLinks,
} from './links'
import { toSlug, readingTimeMinutes, deriveExcerpt } from '../../utils/text'
import { generate } from './providers'
import type { AIProviderName, GenerateResult } from './providers/types'
import { estimateCost } from './cost'
import { buildSystemPrompt, dateContext } from './prompts/system'
import { OUTLINE_SYSTEM, outlinePrompt, type ArticleOutline } from './prompts/outline.prompt'
import { sectionPrompt, introPrompt } from './prompts/article.prompt'
import { SEO_SYSTEM, seoPrompt, type SeoMetadata } from './prompts/seo.prompt'
import { faqPrompt } from './prompts/faq.prompt'
import { EDITORIAL_SYSTEM, editorialPrompt } from './prompts/editorial.prompt'
import { findCoverImage } from './image.service'
import { formatFactSheet, researchTopic, type ResearchSource } from './research'
import {
  appendSourcesSection,
  checkArticleQuality,
  clampAtWord,
  decidePublication,
  type EditorialScores,
} from './quality'
import { triggerRevalidation, postPaths } from '../revalidation/revalidation.service'

export interface GenerateArticleInput {
  topic: string
  categoryId: string
  authorId: string
  tagIds?: string[]
  /** Provider for this run (defaults to env DEFAULT_AI_PROVIDER). */
  provider?: AIProviderName
  /** Higher-quality model for section content (defaults to the provider default). */
  contentModel?: string
  /** Publish immediately vs save as draft. */
  autoPublish?: boolean
  /** When triggered by a cron job, links the GenerationLog back to it. */
  cronJobId?: string
  /** Trending angle from campaign research — steers the outline and voice. */
  angle?: string
  /** Campaign slot: future → SCHEDULED for this time, past → PUBLISHED now. */
  scheduledFor?: Date
  /** Campaign item this post fills (recorded in GenerationLog metadata). */
  campaignItemId?: string
}

/** Accumulates token usage + cost across every call in the pipeline. */
class UsageTracker {
  promptTokens = 0
  completionTokens = 0
  cost = 0
  readonly models = new Set<string>()

  /** Cost of calls made outside `generate` (e.g. the web-search research step). */
  addCost(usd: number): void {
    this.cost += usd
  }

  record(result: GenerateResult): GenerateResult {
    this.promptTokens += result.usage.promptTokens
    this.completionTokens += result.usage.completionTokens
    this.models.add(result.model)
    const c = estimateCost(result.model, result.usage)
    if (c !== null) this.cost += c
    return result
  }

  get totalTokens(): number {
    return this.promptTokens + this.completionTokens
  }
}

async function uniqueSlug(base: string): Promise<string> {
  const root = toSlug(base) || 'article'
  let candidate = root
  let n = 1
  while (n < 1000) {
    const clash = await prisma.post.findUnique({ where: { slug: candidate }, select: { id: true } })
    if (!clash) return candidate
    n += 1
    candidate = `${root}-${n}`
  }
  return `${root}-${Date.now()}`
}

/** Research sources stored on a campaign item (WEB_SEARCH research mode). */
async function campaignItemSources(itemId?: string): Promise<ResearchSource[]> {
  if (!itemId) return []
  const item = await prisma.campaignItem.findUnique({ where: { id: itemId }, select: { sources: true } })
  const raw = Array.isArray(item?.sources) ? item.sources : []
  return raw
    .map((s) => s as { title?: unknown; url?: unknown })
    .filter((s): s is { title?: string; url: string } => typeof s?.url === 'string' && /^https?:\/\//.test(s.url))
    .map((s) => ({ title: typeof s.title === 'string' ? s.title : s.url, url: s.url }))
}

/** Editorial checklist pass (cheap model). Null if the model's reply is unusable. */
async function scoreArticle(
  input: GenerateArticleInput,
  article: string,
  factSheet: string | null,
  usage: UsageTracker,
): Promise<EditorialScores | null> {
  try {
    const res = usage.record(
      await generate({
        provider: input.provider,
        system: EDITORIAL_SYSTEM,
        messages: editorialPrompt({ topic: input.topic, article, factSheet }),
        maxTokens: 1200,
      }),
    )
    const s = extractJson<EditorialScores>(res.text)
    const num = (v: unknown) => (typeof v === 'number' ? v : Number(v) || 0)
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String).slice(0, 20) : [])
    return {
      originality: num(s.originality),
      accuracy: num(s.accuracy),
      searchIntent: num(s.searchIntent),
      readability: num(s.readability),
      transparency: num(s.transparency),
      practicalValue: num(s.practicalValue),
      unsupportedClaims: list(s.unsupportedClaims),
      uncertainties: list(s.uncertainties),
      ...(typeof s.primaryKeyword === 'string' ? { primaryKeyword: s.primaryKeyword } : {}),
      secondaryKeywords: list(s.secondaryKeywords),
    }
  } catch (err) {
    logger.warn('editorial checklist failed', { topic: input.topic, error: String(err) })
    return null
  }
}

/**
 * Full generation pipeline (docs/content-rules.md):
 *   research (web search → fact sheet) → outline → intro + sections (parallel)
 *   → FAQ → SEO → links + sources → quality gate → cover image → save
 * The gate decides: publish as requested, hold as DRAFT (unverified or weak),
 * or fail the job (refusal/invented experience). Usage and cost go to
 * GenerationLog, with the editorial report in its metadata.
 */
export async function generateArticle(input: GenerateArticleInput): Promise<{
  postId: string
  slug: string
  status: PostStatus
}> {
  const startedAt = Date.now()
  const usage = new UsageTracker()
  const angleNote = input.angle
    ? `ARTICLE ANGLE (stay on this; it's what readers are searching for right now):\n${input.angle}`
    : undefined
  const contentModel = input.contentModel // undefined → provider default

  // Validate the category up front so we fail before spending tokens.
  const category = await prisma.category.findUnique({
    where: { id: input.categoryId },
    select: { id: true },
  })
  if (!category) throw new NotFoundError('Category not found')

  try {
    // ── Step 0: Research (web search → fact sheet) ───────────
    const research = await researchTopic({
      topic: input.topic,
      ...(input.angle ? { angle: input.angle } : {}),
      seedSources: await campaignItemSources(input.campaignItemId),
    })
    usage.addCost(research.cost)
    const sheet = research.sheet
    const factSheet = sheet ? formatFactSheet(sheet) : null
    const system = buildSystemPrompt(
      [
        angleNote,
        factSheet ??
          'NO RESEARCH IS AVAILABLE for this article. Do not state specific figures, prices, specs, dates, versions or product models; explain concepts and trade-offs generally.',
      ]
        .filter(Boolean)
        .join('\n\n'),
    )

    // ── Step 1: Outline (cheap model) ────────────────────────
    const outlineRes = usage.record(
      await generate({
        provider: input.provider,
        system: `${OUTLINE_SYSTEM}\n\n${dateContext()}`,
        messages: outlinePrompt(
          input.topic,
          input.angle,
          sheet && factSheet ? { articleType: sheet.articleType, factSheet } : undefined,
        ),
        maxTokens: 1500,
      }),
    )
    const outline = extractJson<ArticleOutline>(outlineRes.text)
    if (!outline.h1 || !Array.isArray(outline.sections) || outline.sections.length === 0) {
      throw new ServiceUnavailableError('AI returned an unusable outline')
    }
    const allH2s = outline.sections.map((s) => s.h2)

    // Recent published posts the sections may link to (internal links).
    const related = await prisma.post.findMany({
      where: { status: 'PUBLISHED', publishedAt: { lte: new Date() } },
      select: { title: true, slug: true },
      orderBy: { publishedAt: 'desc' },
      take: 40,
    })

    // ── Step 2: Intro + sections (parallel) ──────────────────
    const [introRes, ...sectionResults] = await Promise.all([
      generate({
        provider: input.provider,
        model: contentModel,
        system,
        messages: introPrompt(input.topic, outline.h1),
        maxTokens: 250,
        temperature: 0.9,
      }),
      ...outline.sections.map((section) =>
        generate({
          provider: input.provider,
          model: contentModel,
          system,
          messages: sectionPrompt({
            topic: input.topic,
            h1: outline.h1,
            section,
            allH2s,
            related,
            ...(sheet ? { articleType: sheet.articleType } : {}),
          }),
          maxTokens: 700,
          temperature: 0.85,
        }),
      ),
    ])
    usage.record(introRes)
    sectionResults.forEach((r) => usage.record(r))

    // ── Step 3: FAQ ──────────────────────────────────────────
    let faqMarkdown = ''
    if (outline.faqs?.length) {
      const faqRes = usage.record(
        await generate({
          provider: input.provider,
          model: contentModel,
          system,
          messages: faqPrompt(input.topic, outline.faqs.slice(0, 3)),
          maxTokens: 500,
          temperature: 0.8,
        }),
      )
      faqMarkdown = faqRes.text.trim()
    }

    // ── Assemble body ────────────────────────────────────────
    const body = [
      introRes.text.trim(),
      ...sectionResults.map((r) => r.text.trim()),
      faqMarkdown,
    ]
      .filter(Boolean)
      .join('\n\n')

    // Products → store search links; Sources list from the research; dead links → plain text.
    const linked = await verifyLinks(
      appendSourcesSection(
        keepKnownInternalLinks(
          expandBuyLinks(body, detectMarket(input.topic, input.angle, outline.h1)),
          related.map((r) => r.slug),
        ),
        sheet?.sources ?? [],
      ),
    )
    const disclosure = affiliateDisclosure(linked)

    // Sanitize in case the model emitted inline HTML.
    const content = sanitizeHtml(disclosure ? `${linked}\n\n${disclosure}` : linked)

    // ── Quality gate (deterministic checks + editorial checklist) ──
    const report = checkArticleQuality(content, {
      // Only URLs the research actually found count as real citations.
      allowedSources: (sheet?.sources ?? []).map((s) => s.url),
      expectedH2s: allH2s,
    })
    if (report.hardFailures.length) {
      // Unusable draft (refusal text, invented experience…): fail so the job retries.
      throw new ServiceUnavailableError(`Quality gate rejected the article: ${report.hardFailures.join('; ')}`)
    }
    const scores = await scoreArticle(input, content, factSheet, usage)
    const gate = decidePublication({ researched: Boolean(sheet), report, scores })
    if (gate.decision === 'draft') {
      logger.warn('article held as draft by quality gate', { topic: input.topic, reasons: gate.reasons })
    }

    // ── Step 4: SEO metadata ─────────────────────────────────
    const seoRes = usage.record(
      await generate({
        provider: input.provider,
        system: `${SEO_SYSTEM}\n\n${dateContext()}`,
        messages: seoPrompt(input.topic, content),
        maxTokens: 500,
      }),
    )
    let seo: SeoMetadata
    try {
      seo = extractJson<SeoMetadata>(seoRes.text)
    } catch {
      // SEO is non-critical — fall back to derived values.
      seo = {
        metaTitle: outline.h1.slice(0, 60),
        metaDescription: deriveExcerpt(content, 160),
        keywords: [],
        excerpt: deriveExcerpt(content, 180),
      }
    }

    // ── Step 5: Cover image (optional) ───────────────────────
    // Skip photos other posts already use, so the homepage doesn't repeat images.
    const usedCovers = await prisma.post.findMany({
      where: { coverImage: { not: null } },
      select: { coverImage: true },
    })
    const cover = await findCoverImage(
      seo.keywords ?? [],
      outline.h1,
      usedCovers.map((p) => p.coverImage!),
    )

    // ── Step 6: Persist ──────────────────────────────────────
    const slug = await uniqueSlug(outline.h1)
    // Never publish (now or on a schedule) unless the gate passed.
    const passed = gate.decision === 'publish'
    const scheduledFor =
      passed && input.scheduledFor && input.scheduledFor.getTime() > Date.now() ? input.scheduledFor : null
    const scheduled = scheduledFor !== null
    const publish = passed && !scheduled && (input.autoPublish === true || Boolean(input.scheduledFor))
    const metaTitle = clampAtWord(seo.metaTitle || outline.h1, 60)
    const metaDescription = clampAtWord(seo.metaDescription || deriveExcerpt(content, 160), 160)
    const primaryModel = contentModel ?? outlineRes.model
    const provider = input.provider ?? outlineRes.provider

    const post = await prisma.post.create({
      data: {
        title: outline.h1,
        slug,
        content,
        excerpt: (seo.excerpt || deriveExcerpt(content)).slice(0, 300),
        metaTitle,
        metaDescription,
        keywords: (seo.keywords ?? []).slice(0, 12),
        coverImage: cover?.url ?? null,
        coverImageAlt: cover?.alt ?? null,
        coverImageCredit: cover?.credit ?? null,
        status: scheduled
          ? PostStatus.SCHEDULED
          : publish
            ? PostStatus.PUBLISHED
            : PostStatus.DRAFT,
        isAIGenerated: true,
        aiProvider: provider,
        aiModel: primaryModel,
        readingTime: readingTimeMinutes(content),
        publishedAt: publish ? new Date() : null,
        scheduledFor,
        author: { connect: { id: input.authorId } },
        category: { connect: { id: input.categoryId } },
        ...(input.tagIds?.length
          ? { tags: { connect: input.tagIds.map((id) => ({ id })) } }
          : {}),
      },
      select: { id: true, slug: true, status: true },
    })

    const durationMs = Date.now() - startedAt
    await prisma.generationLog.create({
      data: {
        postId: post.id,
        cronJobId: input.cronJobId ?? null,
        status: 'SUCCESS',
        provider,
        model: primaryModel,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        cost: usage.cost,
        durationMs,
        metadata: {
          topic: input.topic,
          modelsUsed: Array.from(usage.models),
          sections: outline.sections.length,
          hadCoverImage: Boolean(cover),
          ...(input.angle ? { angle: input.angle } : {}),
          // Editorial report (docs/content-rules.md §12) for review in the admin/logs.
          editorial: {
            decision: gate.decision,
            reasons: gate.reasons,
            articleType: sheet?.articleType ?? null,
            research: sheet
              ? { facts: sheet.facts.length, searches: research.searches }
              : { unavailable: research.unavailableReason ?? 'unknown' },
            seoTitle: metaTitle,
            metaDescription,
            slug,
            primaryKeyword: scores?.primaryKeyword ?? null,
            secondaryKeywords: scores?.secondaryKeywords ?? seo.keywords ?? [],
            sources: (sheet?.sources ?? [])
              .filter((s) => content.includes(s.url))
              .map((s) => ({ title: s.title, url: s.url })),
            internalLinks: [...content.matchAll(/\]\((\/blog\/[a-z0-9-]+)\)/g)].map((m) => m[1]!),
            checklist: scores
              ? {
                  originality: scores.originality,
                  accuracy: scores.accuracy,
                  searchIntent: scores.searchIntent,
                  readability: scores.readability,
                  transparency: scores.transparency,
                  practicalValue: scores.practicalValue,
                }
              : null,
            unsupportedClaims: scores?.unsupportedClaims ?? [],
            unsupportedFigures: report.unsupportedFigures,
            uncitedLinks: report.uncitedLinks,
            externalSources: report.externalSources,
            uncertainties: [...(sheet?.uncertainties ?? []), ...(scores?.uncertainties ?? [])].slice(0, 20),
          },
          ...(input.campaignItemId ? { campaignItemId: input.campaignItemId } : {}),
        } satisfies Prisma.InputJsonValue,
      },
    })

    logger.info('article generated', {
      postId: post.id,
      durationMs,
      totalTokens: usage.totalTokens,
      cost: usage.cost,
    })

    // A freshly auto-published AI post should appear on the site immediately.
    if (publish) void triggerRevalidation(postPaths(post.slug))
    return { postId: post.id, slug: post.slug, status: post.status }
  } catch (err) {
    // Log the failure with whatever usage we accumulated before it broke.
    await prisma.generationLog
      .create({
        data: {
          cronJobId: input.cronJobId ?? null,
          status: 'FAILED',
          provider: input.provider ?? 'anthropic',
          model: input.contentModel ?? 'unknown',
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          totalTokens: usage.totalTokens,
          cost: usage.cost,
          durationMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
          metadata: {
            topic: input.topic,
            ...(input.campaignItemId ? { campaignItemId: input.campaignItemId } : {}),
          } satisfies Prisma.InputJsonValue,
        },
      })
      .catch((e) => logger.error('failed to write GenerationLog', { error: String(e) }))

    throw err
  }
}
