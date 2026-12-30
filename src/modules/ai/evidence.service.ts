import { prisma } from '../../config/database'
import { logger } from '../../config/logger'
import type { ClaimRow } from './claims'
import type { ResearchSource } from './research'
import { host } from './webpage'

/**
 * Research evidence in the database: the pages research read (WebSource) and the claim
 * records (ClaimRecord) of each article. Saving is best-effort — a database hiccup must never
 * lose a finished article, so errors are logged, not thrown.
 */

// Long docs pages (Python's What's New is ~115k chars) must be stored whole: the review checks
// figures against this text, and a cut-off copy reads as "figure not on the cited page".
const MAX_TEXT = 200_000
const canonical = (url: string) => url.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()
const date = (iso?: string) => (iso && !Number.isNaN(new Date(iso).getTime()) ? new Date(iso) : null)

/** Upsert the pages research read, with their text. Returns url → WebSource id. */
export async function saveSources(sources: ResearchSource[], pageTexts: Map<string, string>): Promise<Map<string, string>> {
  const ids = new Map<string, string>()
  for (const s of sources) {
    try {
      const data = {
        finalUrl: s.url,
        host: host(s.url),
        title: s.title?.slice(0, 300) || null,
        siteName: s.publisher?.slice(0, 120) || null,
        author: s.author?.slice(0, 200) || null,
        publishedAt: date(s.publishedAt),
        modifiedAt: date(s.modifiedAt),
        kind: s.kind ?? 'other',
        text: pageTexts.get(s.url)?.slice(0, MAX_TEXT) ?? null,
        fetchedAt: new Date(),
      }
      const row = await prisma.webSource.upsert({
        where: { url: canonical(s.url) },
        create: { url: canonical(s.url), ...data },
        update: data,
        select: { id: true },
      })
      ids.set(canonical(s.url), row.id)
    } catch (err) {
      logger.warn('could not save research source', { url: s.url, error: String(err) })
    }
  }
  return ids
}

/** Replace a post's claim records for one stage (research or article). */
export async function saveClaimRecords(postId: string, stage: ClaimRow['stage'], rows: ClaimRow[], sourceIds = new Map<string, string>()): Promise<void> {
  try {
    if (!sourceIds.size) {
      const urls = [...new Set(rows.map((r) => r.url).filter((u): u is string => Boolean(u)).map(canonical))]
      if (urls.length) {
        const known = await prisma.webSource.findMany({ where: { url: { in: urls } }, select: { id: true, url: true } })
        for (const k of known) sourceIds.set(k.url, k.id)
      }
    }
    await prisma.$transaction([
      prisma.claimRecord.deleteMany({ where: { postId, stage } }),
      prisma.claimRecord.createMany({
        data: rows.map((r) => ({
          postId,
          stage: r.stage,
          text: r.text.slice(0, 2000),
          kind: r.kind ?? null,
          url: r.url ?? null,
          sourceId: r.url ? (sourceIds.get(canonical(r.url)) ?? null) : null,
          passage: r.passage?.slice(0, 1000) ?? null,
          status: r.status,
          confidence: r.confidence,
          sourceDate: date(r.sourceDate),
          note: r.note?.slice(0, 500) ?? null,
        })),
      }),
    ])
  } catch (err) {
    logger.warn('could not save claim records', { postId, stage, error: String(err) })
  }
}

/** Stored page texts for these URLs (re-reviews reuse them instead of downloading again). */
export async function storedPageTexts(urls: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!urls.length) return out
  try {
    const rows = await prisma.webSource.findMany({
      where: { url: { in: [...new Set(urls.map(canonical))] }, text: { not: null } },
      select: { url: true, text: true },
    })
    const byUrl = new Map(rows.map((r) => [r.url, r.text!]))
    // Keyed by the exact URL the article cites (the review's page cache looks them up as written).
    for (const u of urls) {
      const text = byUrl.get(canonical(u))
      if (text) out.set(u, text)
    }
  } catch (err) {
    logger.warn('could not read stored sources', { error: String(err) })
  }
  return out
}
