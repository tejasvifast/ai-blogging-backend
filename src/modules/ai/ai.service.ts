import { PostStatus, type Prisma } from '@prisma/client'
import { prisma } from '../../config/database'
import { env } from '../../config/env'
import { logger } from '../../config/logger'
import { NotFoundError, ServiceUnavailableError } from '../../utils/errors'
import { extractJson } from '../../utils/json'
import { sanitizeHtml } from '../../utils/sanitize'
import {
  affiliateDisclosure,
  detectMarket,
  expandBuyLinks,
  keepKnownInternalLinks,
  normalizeCitations,
  verifyLinks,
} from './links'
import { toSlug, readingTimeMinutes, deriveExcerpt, isNearDuplicate } from '../../utils/text'
import { generate } from './providers'
import type { AIProviderName, ChatMessage, GenerateResult } from './providers/types'
import { estimateCost } from './cost'
import { buildSystemPrompt, dateContext } from './prompts/system'
import { OUTLINE_SYSTEM, outlinePrompt, type ArticleOutline } from './prompts/outline.prompt'
import { sectionPrompt, introPrompt } from './prompts/article.prompt'
import { SEO_SYSTEM, seoPrompt, type SeoMetadata } from './prompts/seo.prompt'
import { faqPrompt } from './prompts/faq.prompt'
import { findCoverImage } from './image.service'
import { assessResearch, formatFactSheet, researchTopic, type FactSheet, type ResearchSource } from './research'
import { appendSourcesSection, checkArticleQuality, clampAtWord } from './quality'
import { researchRecord, reviewArticle, scoreEditorial, type ArticleReviewResult } from './review'
import { researchTopicLocal } from './research.local'
import { researchTopicWeb } from './research.web'
import { researchClaimRows } from './claims'
import { saveClaimRecords, saveSources } from './evidence.service'
import { crossCheckArticle, withCrossCheck } from './crosscheck'
import { revisePrompt } from './prompts/revise.prompt'
import { applyEdits, evidenceFor, flaggedSentences, parseEdits, removeSentences } from './repair'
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
  /** Publish immediately vs save as draft (ignored while REQUIRE_EDITOR_APPROVAL is on). */
  autoPublish?: boolean
  /** When triggered by a cron job, links the GenerationLog back to it. */
  cronJobId?: string
  /** Trending angle from campaign research — steers the outline and voice. */
  angle?: string
  /**
   * Campaign slot. With editor approval on, it's stored as the proposed time on the DRAFT
   * and used when the editor approves; otherwise future → SCHEDULED, past → PUBLISHED.
   */
  scheduledFor?: Date
  /** Campaign item this post fills (recorded in GenerationLog metadata). */
  campaignItemId?: string
  /** Source pages to research from (feed items, campaign sources, related links). */
  seedSources?: ResearchSource[]
  /** Hosts of the company/project the topic is about (web research marks them "official"). */
  officialHosts?: string[]
  /** Whether a PASS still waits for an editor (defaults to REQUIRE_EDITOR_APPROVAL). */
  requireEditor?: boolean
  /** Told each step as it starts (researching, writing, reviewing…), for progress displays. */
  onStage?: (stage: string) => void
}

const RANK = { FAIL: 0, NEEDS_REVISION: 1, PASS: 2 } as const

/** What the automatic revision must fix: flagged claims, with why. Empty = nothing it can fix. */
export function revisionProblems(
  review: ArticleReviewResult,
  unsupported: string[] = [],
  extra: string[] = [],
  sheet: FactSheet | null = null,
): string[] {
  // Each claim comes with what the research says about it, so the fix is exact, not a guess.
  const withEvidence = (line: string, text: string, urls: string[] = []) => {
    if (!sheet) return line
    const evidence = evidenceFor(text, urls, sheet)
    return [line, ...(evidence.length ? evidence.map((e) => `    evidence: ${e}`) : ['    evidence: none in the research'])].join('\n')
  }
  const lines = [
    ...review.claims
      .filter((c) => c.verdict === 'not_found' || c.verdict === 'unsourced')
      .map((c) =>
        withEvidence(
          `- "${c.text}" — ${c.verdict === 'unsourced' ? 'no source link' : `not on the cited page: ${c.missing.join(', ')}`}`,
          c.text,
          c.urls,
        ),
      ),
    ...(review.factCheck ?? [])
      .filter((f) => f.verdict !== 'supported')
      .map((f) => withEvidence(`- "${f.claim}" — fact check: ${f.verdict}${f.why ? ` (${f.why})` : ''}`, f.claim)),
    ...review.unattributedBenchmarks.map(
      (b) => `- "${b}" — performance figure without who measured it: write "<company> says …" when the company measured it, or remove the figure`,
    ),
    ...review.records.filter((r) => r.status === 'OUTDATED').map((r) => `- "${r.text}" — ${r.note ?? 'source may be out of date'}`),
    ...unsupported.map((u) => withEvidence(`- "${u}" — not supported by the research`, u)),
    ...extra,
  ]
  return [...new Set(lines)].slice(0, 15)
}

/** Ranks a review for "did the revision help": status first, then fewer flagged problems. */
export function reviewScore(review: ArticleReviewResult, problems: number): number {
  return RANK[review.status] * 1000 - problems * 10 - review.reasons.length
}

/** A revision is usable only if it is complete and adds no links the original didn't have. */
export function acceptableRevision(original: string, revised: string, expectedH2s: string[], allowedUrls: string[]): boolean {
  const links = (md: string) => new Set([...md.matchAll(/\]\((https?:\/\/[^\s)]+)\)/g)].map((m) => m[1]!))
  const wordCount = (md: string) => md.split(/\s+/).filter(Boolean).length
  const allowed = new Set([...links(original), ...allowedUrls])
  return (
    checkArticleQuality(revised, { expectedH2s }).hardFailures.length === 0 &&
    wordCount(revised) >= wordCount(original) * 0.7 &&
    [...links(revised)].every((u) => allowed.has(u))
  )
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
  const item = await prisma.campaignItem.findUnique({
    where: { id: itemId },
    select: { sources: true },
  })
  const raw = Array.isArray(item?.sources) ? item.sources : []
  return raw
    .map((s) => s as { title?: unknown; url?: unknown })
    .filter(
      (s): s is { title?: string; url: string } =>
        typeof s?.url === 'string' && /^https?:\/\//.test(s.url),
    )
    .map((s) => ({ title: typeof s.title === 'string' ? s.title : s.url, url: s.url }))
}

/**
 * Generation stopped before writing (duplicate topic, insufficient research). Nothing is
 * saved; the reason goes to GenerationLog and, for campaigns, the item's error.
 * `retryable: false` tells the worker not to spend more retries on it.
 */
export class GenerationStoppedError extends Error {
  constructor(
    message: string,
    readonly stage: 'duplicate_topic' | 'research_insufficient',
    readonly retryable: boolean,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'GenerationStoppedError'
  }
}

/** An existing article (live, scheduled or draft) that already covers this topic. */
async function findDuplicate(
  topic: string,
  angle?: string,
): Promise<{ slug: string; title: string } | null> {
  const posts = await prisma.post.findMany({
    where: { status: { in: [PostStatus.PUBLISHED, PostStatus.SCHEDULED, PostStatus.DRAFT] } },
    select: { slug: true, title: true },
  })
  const candidates = [topic, angle].filter((t): t is string => Boolean(t))
  return posts.find((p) => candidates.some((c) => isNearDuplicate(c, p.title))) ?? null
}

/**
 * Full generation pipeline (docs/content-rules.md, TECHSAHI_QUALITY_STANDARDS.md §2):
 *   duplicate check → research (search + read sources → brief + fact sheet)
 *   → STOP if research is insufficient → outline → intro + sections → FAQ
 *   → links + sources → editorial review (gate + claim-by-claim source check +
 *   separate fact check + checklist) → SEO → cover → save with its ArticleReview.
 * Only a PASS can go live, and with REQUIRE_EDITOR_APPROVAL (default) even a PASS waits
 * as a DRAFT for an editor. Refusal/invented-experience output fails the job (retry).
 */
export async function generateArticle(input: GenerateArticleInput): Promise<{
  postId: string
  slug: string
  status: PostStatus
  /** The editorial review's decision (PASS / NEEDS_REVISION / FAIL). */
  reviewStatus: keyof typeof RANK
}> {
  const startedAt = Date.now()
  const usage = new UsageTracker()
  const stage = (name: string) => {
    try {
      input.onStage?.(name)
    } catch {
      /* progress reporting never breaks generation */
    }
  }
  const angleNote = input.angle
    ? `ARTICLE ANGLE (stay on this; it's what readers are searching for right now):\n${input.angle}`
    : undefined
  const contentModel = input.contentModel // undefined → provider default
  // Research, fact-check and checklist run on the free local model when it's the default;
  // the writing can use another provider (WRITER_PROVIDER, e.g. Claude Haiku).
  const writer = input.provider ?? (env.WRITER_PROVIDER || env.DEFAULT_AI_PROVIDER)
  const checker = env.DEFAULT_AI_PROVIDER === 'local' ? ('local' as const) : input.provider

  // Validate the category up front so we fail before spending tokens.
  const category = await prisma.category.findUnique({
    where: { id: input.categoryId },
    select: { id: true },
  })
  if (!category) throw new NotFoundError('Category not found')

  try {
    // ── Step 0a: Don't write what we already have ────────────
    const duplicate = await findDuplicate(input.topic, input.angle)
    if (duplicate) {
      throw new GenerationStoppedError(
        `Topic duplicates the existing article "${duplicate.title}" (/blog/${duplicate.slug})`,
        'duplicate_topic',
        false,
        { duplicateOf: duplicate.slug },
      )
    }

    // ── Step 0b: Research (search + read sources → brief + fact sheet) ──
    stage('researching')
    // Local model: free research from the given source pages; otherwise the web-search step.
    const seedSources = [...(input.seedSources ?? []), ...(await campaignItemSources(input.campaignItemId))]
    const researchArgs = { topic: input.topic, ...(input.angle ? { angle: input.angle } : {}), seedSources }
    const research =
      env.DEFAULT_AI_PROVIDER !== 'local'
        ? await researchTopic(researchArgs)
        : env.WEB_RESEARCH
          ? await researchTopicWeb({ ...researchArgs, ...(input.officialHosts ? { officialHosts: input.officialHosts } : {}) })
          : await researchTopicLocal(researchArgs)
    usage.addCost(research.cost)
    const sheet = research.sheet
    const sufficiency = assessResearch(sheet)
    if (!sheet || !sufficiency.sufficient) {
      // Research comes first: never write an article the research can't support.
      throw new GenerationStoppedError(
        `Research insufficient — article not written: ${[research.unavailableReason, ...sufficiency.reasons].filter(Boolean).join('; ')}`,
        'research_insufficient',
        // Retrying the same topic rarely finds better sources and costs another research run.
        false,
        {
          research: researchRecord(sheet, {
            searches: research.searches,
            fetches: research.fetches,
            ...(research.log ? { log: research.log.slice(0, 80) } : {}),
          }),
        },
      )
    }
    const factSheet = formatFactSheet(sheet)
    const system = buildSystemPrompt([angleNote, factSheet].filter(Boolean).join('\n\n'))

    // ── Step 1: Outline (cheap model) ────────────────────────
    stage(`writing (${writer})`)
    const outlineMessages = outlinePrompt(input.topic, input.angle, {
      articleType: sheet.articleType,
      factSheet,
    })
    const askOutline = (messages: ChatMessage[]) =>
      generate({
        provider: writer,
        system: `${OUTLINE_SYSTEM}\n\n${dateContext()}`,
        messages,
        maxTokens: 1500,
      }).then((r) => usage.record(r))
    const outlineRes = await askOutline(outlineMessages)
    let outline: ArticleOutline
    try {
      outline = extractJson<ArticleOutline>(outlineRes.text)
    } catch {
      // One cheap re-ask for malformed JSON (an unescaped quote kills a whole topic otherwise).
      const again = await askOutline([
        ...outlineMessages,
        { role: 'assistant', content: outlineRes.text },
        { role: 'user', content: 'That reply was not valid JSON. Return only the JSON object, with any quotes inside strings escaped.' },
      ])
      outline = extractJson<ArticleOutline>(again.text)
    }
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

    // ── Step 2: Intro + sections ─────────────────────────────
    // Parallel on hosted models; one at a time on the local model, which serves one request at
    // a time — queued requests would use up their timeout while waiting their turn.
    const writeIntro = () =>
      generate({
        provider: writer,
        model: contentModel,
        system,
        messages: introPrompt(input.topic, outline.h1),
        maxTokens: 250,
        temperature: 0.9,
      })
    const writeSections = outline.sections.map(
      (section) => () =>
        generate({
          provider: writer,
          model: contentModel,
          system,
          messages: sectionPrompt({
            topic: input.topic,
            h1: outline.h1,
            section,
            allH2s,
            related,
            articleType: sheet.articleType,
          }),
          maxTokens: 700,
          temperature: 0.85,
        }),
    )
    let introRes: GenerateResult
    let sectionResults: GenerateResult[]
    if (writer === 'local') {
      introRes = await writeIntro()
      sectionResults = []
      for (const writeSection of writeSections) sectionResults.push(await writeSection())
    } else {
      ;[introRes, sectionResults] = await Promise.all([writeIntro(), Promise.all(writeSections.map((w) => w()))])
    }
    usage.record(introRes)
    sectionResults.forEach((r) => usage.record(r))

    // ── Step 3: FAQ ──────────────────────────────────────────
    let faqMarkdown = ''
    if (outline.faqs?.length) {
      const faqRes = usage.record(
        await generate({
          provider: writer,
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
    const body = [introRes.text.trim(), ...sectionResults.map((r) => r.text.trim()), faqMarkdown]
      .filter(Boolean)
      .join('\n\n')

    // Products → store search links; Sources list from the research; dead links → plain text.
    const linked = await verifyLinks(
      appendSourcesSection(
        keepKnownInternalLinks(
          expandBuyLinks(normalizeCitations(body), detectMarket(input.topic, input.angle, outline.h1)),
          related.map((r) => r.slug),
        ),
        sheet.sources,
      ),
    )
    const disclosure = affiliateDisclosure(linked)

    // Sanitize in case the model emitted inline HTML.
    let content = sanitizeHtml(disclosure ? `${linked}\n\n${disclosure}` : linked)

    // ── Editorial review ────────────────────────────────────
    const hard = checkArticleQuality(content, { expectedH2s: allH2s }).hardFailures
    if (hard.length) {
      // Unusable draft (refusal text, invented experience…): fail so the job retries.
      throw new ServiceUnavailableError(`Quality gate rejected the article: ${hard.join('; ')}`)
    }
    // Paid checks (fact-check pass + checklist) only with AUTO_REVIEW; otherwise the editor
    // runs them from admin ("Run review") so generation never spends extra credit.
    // Other posts: an article that repeats one of ours is held.
    const existingPosts = await prisma.post.findMany({
      where: { status: { not: 'ARCHIVED' } },
      select: { slug: true, content: true },
      orderBy: { createdAt: 'desc' },
      take: 300,
    })
    // After writing, the local model looks every sourced claim up again on the web (free).
    const crossCheck = env.AUTO_REVIEW && env.DEFAULT_AI_PROVIDER === 'local' && env.WEB_RESEARCH
    const runReview = async (md: string) => {
      stage('reviewing')
      const sc = env.AUTO_REVIEW ? await scoreEditorial(input.topic, md, factSheet, (r) => usage.record(r), checker) : null
      const rv = await reviewArticle({
        paidChecks: env.AUTO_REVIEW,
        topic: input.topic,
        content: md,
        sheet,
        pageTexts: research.pageTexts,
        scores: sc,
        expectedH2s: allH2s,
        existingPosts,
        onUsage: (r) => usage.record(r),
      })
      if (crossCheck) stage('cross-checking claims on the web')
      const cc = crossCheck ? await crossCheckArticle({ topic: input.topic, content: md, sources: sheet.sources }) : null
      return { scores: sc, review: withCrossCheck(rv, cc), cross: cc }
    }
    let { scores, review, cross } = await runReview(content)

    // ── Automatic revision of the flagged claims, then review again ──
    // Up to two rounds with a hosted writer (one on the slow local model). The writer returns
    // exact edits (patch mode) with the evidence for each problem; a round is kept only if the
    // article reviews better. Nothing is published without passing.
    const notes: string[] = []
    const rounds = writer === 'local' ? 1 : 2
    const problemsOf = (r: typeof review, sc: typeof scores, cc: typeof cross) =>
      revisionProblems(r, sc?.unsupportedClaims, cc?.problems, sheet)
    const accept = async (revised: string, label: string) => {
      const second = await runReview(revised)
      const kept =
        reviewScore(second.review, problemsOf(second.review, second.scores, second.cross).length) >
        reviewScore(review, problemsOf(review, scores, cross).length)
      notes.push(kept ? `${label}. Before: ${review.reasons.join('; ')}` : `${label} discarded (it reviewed no better: ${second.review.reasons.join('; ')})`)
      if (kept) {
        content = revised
        ;({ scores, review, cross } = second)
      }
      return kept
    }
    const rebuild = (head: string) => {
      const withSources = appendSourcesSection(head, sheet.sources)
      const d2 = affiliateDisclosure(withSources)
      return sanitizeHtml(d2 ? `${withSources}\n\n${d2}` : withSources)
    }
    const headOf = (md: string) => {
      const cut = md.search(/^##\s+(?:Sources|References)\b/im)
      return (cut >= 0 ? md.slice(0, cut) : md).replace(disclosure ?? '\u0000', '').trimEnd()
    }
    for (let round = 1; round <= rounds && env.AUTO_REVIEW && review.status === 'NEEDS_REVISION'; round++) {
      const problems = problemsOf(review, scores, cross)
      if (!problems.length) break
      stage(`revising (round ${round}, ${problems.length} flagged claim(s))`)
      let kept = false
      try {
        const head = headOf(content)
        const res = usage.record(
          await generate({
            provider: writer,
            model: contentModel,
            system,
            messages: revisePrompt(head, problems),
            maxTokens: 1500,
            contextTokens: 16384,
            temperature: 0.3,
          }),
        )
        const { text, applied } = applyEdits(head, parseEdits(res.text))
        const revisedHead = normalizeCitations(text)
        if (!applied) {
          notes.push(`Revision round ${round}: no usable edits`)
        } else if (acceptableRevision(head, revisedHead, allH2s, sheet.sources.map((s) => s.url))) {
          kept = await accept(rebuild(revisedHead), `Revised automatically (round ${round}, ${applied} edit(s) for ${problems.length} problem(s))`)
        } else {
          notes.push(`Revision round ${round} discarded (incomplete, shortened or added links)`)
        }
      } catch (err) {
        notes.push(`Revision round ${round} failed: ${String(err).slice(0, 200)}`)
      }
      logger.info('automatic revision', { topic: input.topic, round, note: notes.at(-1), status: review.status })
      if (!kept) break
    }
    // Last, model-free step: remove sentences that still can't be verified, if the article
    // stays complete — accuracy before length.
    if (env.AUTO_REVIEW && review.status === 'NEEDS_REVISION') {
      const head = headOf(content)
      const trimmed = removeSentences(head, flaggedSentences(head, review))
      if (trimmed && checkArticleQuality(trimmed, { expectedH2s: allH2s }).hardFailures.length === 0) {
        stage('removing unverified sentences')
        await accept(rebuild(trimmed), 'Removed sentences that could not be verified')
        logger.info('unverified sentences removed', { topic: input.topic, note: notes.at(-1), status: review.status })
      }
    }
    const revisionNote = notes.length ? notes.join(' | ') : null
    const report = review.report
    if (review.status !== 'PASS') {
      logger.warn('article held as draft by editorial review', {
        topic: input.topic,
        status: review.status,
        reasons: review.reasons,
      })
    }

    // ── Step 4: SEO metadata ─────────────────────────────────
    const seoRes = usage.record(
      await generate({
        provider: writer,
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
    stage('saving')
    const slug = await uniqueSlug(outline.h1)
    // Never publish (now or on a schedule) unless the review passed; with editor approval
    // on, even a PASS waits as a DRAFT and keeps the campaign slot as its proposed time.
    const passed = review.status === 'PASS'
    const awaitingEditor = input.requireEditor ?? env.REQUIRE_EDITOR_APPROVAL
    const futureSlot =
      input.scheduledFor && input.scheduledFor.getTime() > Date.now() ? input.scheduledFor : null
    const scheduled = passed && !awaitingEditor && futureSlot !== null
    const scheduledFor = scheduled || (awaitingEditor && passed) ? futureSlot : null
    const publish =
      passed &&
      !awaitingEditor &&
      !scheduled &&
      (input.autoPublish === true || Boolean(input.scheduledFor))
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
        // Free checks only → "not reviewed" until the editor runs the full review (a FAIL stays FAIL).
        reviewStatus: env.AUTO_REVIEW || review.status === 'FAIL' ? review.status : null,
        reviews: {
          create: {
            status: review.status,
            decidedBy: 'gate',
            reasons: env.AUTO_REVIEW
              ? review.reasons
              : [...review.reasons, 'free checks only — run the full review before approving'],
            claims: {
              summary: review.summary,
              claims: review.claims.map((c) => ({
                text: c.text,
                figures: c.figures,
                urls: c.urls,
                verdict: c.verdict,
                missing: c.missing,
              })),
              unattributedBenchmarks: review.unattributedBenchmarks,
              factCheck: review.factCheck,
            } as unknown as Prisma.InputJsonValue,
            research: researchRecord(sheet, {
              searches: research.searches,
              fetches: research.fetches,
              ...(research.log ? { log: research.log.slice(0, 80) } : {}),
            }) as unknown as Prisma.InputJsonValue,
            ...(revisionNote ? { note: revisionNote } : {}),
          },
        },
        author: { connect: { id: input.authorId } },
        category: { connect: { id: input.categoryId } },
        ...(input.tagIds?.length ? { tags: { connect: input.tagIds.map((id) => ({ id })) } } : {}),
      },
      select: { id: true, slug: true, status: true },
    })

    // Evidence: the pages research read, the research facts and the article's claims.
    const sourceIds = await saveSources(sheet.sources, research.pageTexts)
    await saveClaimRecords(post.id, 'research', researchClaimRows(sheet, research.rejectedFacts), sourceIds)
    await saveClaimRecords(post.id, 'article', review.records, sourceIds)
    if (cross) await saveClaimRecords(post.id, 'crosscheck', cross.rows)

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
            decision: review.status,
            reasons: review.reasons,
            awaitingEditor: awaitingEditor && passed,
            articleType: sheet.articleType,
            research: {
              facts: sheet.facts.length,
              confirmedFacts: sheet.facts.filter((f) => f.evidenceVerified).length,
              searches: research.searches,
              fetches: research.fetches,
              model: research.model,
            },
            claims: { ...review.summary },
            seoTitle: metaTitle,
            metaDescription,
            slug,
            primaryKeyword: scores?.primaryKeyword ?? null,
            secondaryKeywords: scores?.secondaryKeywords ?? seo.keywords ?? [],
            sources: sheet.sources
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
            uncertainties: [...sheet.uncertainties, ...(scores?.uncertainties ?? [])].slice(0, 20),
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
    return { postId: post.id, slug: post.slug, status: post.status, reviewStatus: review.status }
  } catch (err) {
    // Log the failure with whatever usage we accumulated before it broke.
    await prisma.generationLog
      .create({
        data: {
          cronJobId: input.cronJobId ?? null,
          status: err instanceof GenerationStoppedError ? err.stage.toUpperCase() : 'FAILED',
          provider: writer,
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
            ...(err instanceof GenerationStoppedError
              ? (err.details as Prisma.InputJsonObject)
              : {}),
          } satisfies Prisma.InputJsonValue,
        },
      })
      .catch((e) => logger.error('failed to write GenerationLog', { error: String(e) }))

    throw err
  }
}
