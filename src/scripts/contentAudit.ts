/* eslint-disable no-console -- a CLI report: its output is the point */
import { writeFileSync } from 'node:fs'
import { prisma } from '../config/database'
import { checkArticleQuality } from '../modules/ai/quality'
import { checkBenchmarks, extractClaims, pageCache, summariseClaims, verifyClaims } from '../modules/ai/factcheck'

/**
 * Content side of the quality score (TECHSAHI_QUALITY_STANDARDS.md §4): runs the
 * publishing gate over every live post plus the checks the gate doesn't cover.
 * Read-only.
 *
 *   npm run quality:content [-- --json=out.json] [--claims] [--drafts]
 *
 * --claims also checks every figure-bearing claim against the pages it cites
 * (ai/factcheck.ts; fetches each source once — takes a few minutes).
 * --drafts includes DRAFT posts.
 *
 * Exits 1 when any live post fails a hard check or states unsourced figures, so a
 * regression in published content can't go unnoticed.
 */

/** Product/buying guides: must be research-based and give India prices with dates. */
const PRODUCT_GUIDE = /\b(best|vs\.?|under|buying guide|picks|top \d)\b/i
const PRODUCT_WORDS = /\b(phones?|laptops?|gadgets?|earbuds|watch(es)?|tablets?|cameras?|foldables?)\b/i
const PLACEHOLDER_AUTHORS = /^(site admin|admin|administrator|editor|user|test)$/i

async function main(): Promise<void> {
  const jsonOut = process.argv.find((a) => a.startsWith('--json='))?.slice(7)
  const withClaims = process.argv.includes('--claims')
  const withDrafts = process.argv.includes('--drafts')
  const posts = await prisma.post.findMany({
    where: withDrafts
      ? { OR: [{ status: 'PUBLISHED', publishedAt: { lte: new Date() } }, { status: 'DRAFT' }] }
      : { status: 'PUBLISHED', publishedAt: { lte: new Date() } },
    select: {
      slug: true,
      status: true,
      title: true,
      content: true,
      excerpt: true,
      metaTitle: true,
      metaDescription: true,
      coverImage: true,
      isAIGenerated: true,
      author: { select: { name: true, bio: true } },
    },
    orderBy: { publishedAt: 'desc' },
  })
  const slugs = new Set(posts.map((p) => p.slug))

  const fetchPage = pageCache()
  const rows = await Promise.all(posts.map(async (p) => {
    const q = checkArticleQuality(p.content)
    const internalLinks = new Set(
      [...p.content.matchAll(/\]\(\/blog\/([a-z0-9-]+)\/?\)/g)].map((m) => m[1]).filter((s) => s && s !== p.slug),
    )
    const productGuide = PRODUCT_GUIDE.test(p.title) && PRODUCT_WORDS.test(p.title)
    const problems = [...q.hardFailures, ...q.softFailures]
    if (!/^##\s+Sources\b/im.test(p.content)) problems.push('no Sources section')
    if (!p.metaDescription) problems.push('no meta description')
    else if (p.metaDescription.length > 160) problems.push(`meta description ${p.metaDescription.length} chars`)
    if (/https?:\/\/|\]\(/.test(`${p.excerpt ?? ''} ${p.metaDescription ?? ''}`)) problems.push('URL in excerpt/meta')
    if (!p.coverImage) problems.push('no cover image')
    if (PLACEHOLDER_AUTHORS.test(p.author.name.trim())) problems.push(`placeholder author "${p.author.name}"`)
    if (productGuide) {
      if (!/research-based|did not test|didn't test|not tested/i.test(p.content)) problems.push('product guide lacks a research-based note')
      if (!/₹/.test(p.content) || !/\bas of\b/i.test(p.content)) problems.push('product guide lacks dated INR prices')
    }
    let claims: Awaited<ReturnType<typeof verifyClaims>> | undefined
    const unattributedBenchmarks = checkBenchmarks(p.content)
    if (withClaims) {
      claims = await verifyClaims(extractClaims(p.content), fetchPage)
      if (unattributedBenchmarks.length) problems.push(`${unattributedBenchmarks.length} benchmark claim(s) without attribution`)
      const notFound = claims.filter((c) => c.verdict === 'not_found').length
      if (notFound) problems.push(`${notFound} claim(s) with figures not found on the cited page`)
      const dead = claims.filter((c) => c.verdict === 'dead_link').length
      if (dead) problems.push(`${dead} claim(s) citing a dead page`)
    }
    return {
      slug: p.slug,
      status: p.status,
      ...(claims ? { claimSummary: summariseClaims(claims, unattributedBenchmarks), claims, unattributedBenchmarks } : {}),
      hardFailures: q.hardFailures,
      unsourcedFigureParagraphs: q.unsupportedFigures.length,
      externalSources: q.externalSources,
      internalLinks: internalLinks.size,
      brokenInternalLinks: [...internalLinks].filter((s) => !slugs.has(s!)),
      productGuide,
      problems,
    }
  }))

  const titles = new Map<string, string[]>()
  for (const p of posts) {
    const key = (p.metaTitle || p.title).trim().toLowerCase()
    titles.set(key, [...(titles.get(key) ?? []), p.slug])
  }
  const duplicateTitles = [...titles.values()].filter((s) => s.length > 1)

  const summary = {
    date: new Date().toISOString(),
    published: rows.length,
    passingGate: rows.filter((r) => !r.hardFailures.length && !r.unsourcedFigureParagraphs).length,
    withTwoPlusSources: rows.filter((r) => r.externalSources >= 2).length,
    withInternalLinks: rows.filter((r) => r.internalLinks > 0).length,
    productGuides: rows.filter((r) => r.productGuide).length,
    productGuidesOk: rows.filter((r) => r.productGuide && !r.problems.some((x) => x.startsWith('product guide'))).length,
    placeholderAuthors: rows.filter((r) => r.problems.some((x) => x.startsWith('placeholder author'))).length,
    duplicateTitles,
    posts: rows,
  }
  if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify(summary, null, 1)}\n`)

  console.log(
    `${summary.published} published · ${summary.passingGate} pass the gate · ${summary.withTwoPlusSources} with 2+ sources · ` +
      `${summary.withInternalLinks} with internal links · product guides ${summary.productGuidesOk}/${summary.productGuides} OK`,
  )
  if (withClaims) {
    for (const r of rows) {
      const c = r.claimSummary!
      console.log(
        `  ${r.slug} [${r.status}]: ${c.total} claims · ${c.verified} verified · ${c.notFound} not found · ${c.unverifiable} unverifiable · ${c.unsourced} unsourced · ${c.deadLinks} dead · ${c.unattributedBenchmarks} unattributed benchmarks`,
      )
    }
  }
  for (const r of rows.filter((r) => r.problems.length || r.brokenInternalLinks.length)) {
    console.log(`  ✗ ${r.slug}: ${[...r.problems, ...r.brokenInternalLinks.map((s) => `broken link /blog/${s}`)].join('; ')}`)
  }
  for (const d of duplicateTitles) console.log(`  ✗ duplicate title: ${d.join(', ')}`)
  const blocking = rows.some((r) => r.hardFailures.length || r.unsourcedFigureParagraphs || r.brokenInternalLinks.length)
  if (blocking || duplicateTitles.length) process.exitCode = 1
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
