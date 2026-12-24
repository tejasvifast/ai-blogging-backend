/* eslint-disable no-console -- a CLI report: its output is the point */
import { Prisma } from '@prisma/client'
import { prisma } from '../config/database'
import { env } from '../config/env'
import { crossCheckArticle, withCrossCheck } from '../modules/ai/crosscheck'
import { storedPageTexts } from '../modules/ai/evidence.service'
import { checkArticleQuality } from '../modules/ai/quality'
import { flaggedSentences, removeSentences } from '../modules/ai/repair'
import { formatFactSheet, reviewArticle, scoreEditorial, sheetFromRecord } from '../modules/ai/review'

/**
 * Re-run today's review on stored drafts and show what changed — read-only, no Claude calls
 * (the local model judges; nothing is saved). For each post: the review it got, the review it
 * gets now, and what the model-free safety net would remove.
 *
 *   npm run review:replay -- <postId> [<postId> …]
 *   npm run review:replay            (AI drafts held as NEEDS_REVISION, newest first, up to 5)
 */

async function replay(postId: string): Promise<void> {
  const post = await prisma.post.findUnique({ where: { id: postId }, select: { id: true, title: true, content: true } })
  if (!post) return console.log(`\n${postId}: not found`)
  const [stored, withResearch] = await Promise.all([
    prisma.articleReview.findFirst({ where: { postId, decidedBy: 'gate' }, orderBy: { createdAt: 'desc' }, select: { status: true, reasons: true } }),
    prisma.articleReview.findFirst({ where: { postId, research: { not: Prisma.AnyNull } }, orderBy: { createdAt: 'desc' }, select: { research: true } }),
  ])
  const sheet = sheetFromRecord(withResearch?.research)
  const cited = [...post.content.matchAll(/\]\((https?:\/\/[^\s)]+)\)/g)].map((m) => m[1]!)
  const pageTexts = await storedPageTexts(cited)
  const started = Date.now()
  const scores = await scoreEditorial(post.title, post.content, sheet ? formatFactSheet(sheet) : null, undefined, env.DEFAULT_AI_PROVIDER)
  const reviewed = await reviewArticle({ paidChecks: true, topic: post.title, content: post.content, sheet, pageTexts, scores, allowWithoutResearch: true })
  const cross = sheet && env.WEB_RESEARCH ? await crossCheckArticle({ topic: post.title, content: post.content, sources: sheet.sources }) : null
  const review = withCrossCheck(reviewed, cross)

  console.log(`\n=== ${post.title} (${post.id})`)
  console.log(`before: ${stored?.status ?? '—'} — ${JSON.stringify(stored?.reasons ?? [])}`)
  console.log(`now:    ${review.status} — ${JSON.stringify(review.reasons)}  (${Math.round((Date.now() - started) / 1000)} s)`)
  for (const c of review.claims.filter((c) => c.verdict !== 'verified')) console.log(`  claim ${c.verdict} ${JSON.stringify(c.missing)}: ${c.text.slice(0, 140)}`)
  for (const f of (review.factCheck ?? []).filter((f) => f.verdict !== 'supported')) console.log(`  fact check ${f.verdict}: ${f.claim.slice(0, 120)} — ${f.why.slice(0, 120)}`)
  for (const b of review.unattributedBenchmarks) console.log(`  benchmark: ${b.slice(0, 140)}`)
  if (scores) console.log(`  checklist: ${JSON.stringify({ ...scores, secondaryKeywords: undefined })}`)
  for (const line of cross?.log ?? []) console.log(`  cross-check ${line}`)

  if (review.status !== 'NEEDS_REVISION') return
  const head = post.content.split(/^##\s+(?:Sources|References)\b/im)[0] ?? post.content
  const flagged = flaggedSentences(head, review)
  const trimmed = removeSentences(head, flagged)
  console.log(`  safety net: ${flagged.length} sentence(s) flagged; ${trimmed ? 'removable' : 'NOT removable (article would be gutted)'}`)
  for (const s of flagged) console.log(`    - ${s.slice(0, 160)}`)
  if (trimmed) {
    const hard = checkArticleQuality(trimmed, {}).hardFailures
    console.log(`  after removal: ${hard.length ? `hard failures ${JSON.stringify(hard)}` : 'no hard failures'}`)
  }
}

async function main(): Promise<void> {
  const ids = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const targets = ids.length
    ? ids
    : (
        await prisma.post.findMany({
          where: { isAIGenerated: true, status: 'DRAFT', reviewStatus: 'NEEDS_REVISION' },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: { id: true },
        })
      ).map((p) => p.id)
  for (const id of targets) await replay(id)
  await prisma.$disconnect()
}

main().catch(async (err) => {
  console.error(err)
  await prisma.$disconnect()
  process.exit(1)
})
