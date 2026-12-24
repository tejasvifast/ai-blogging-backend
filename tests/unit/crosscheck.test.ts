import { crossCheckArticle, withCrossCheck, type CrossCheckDeps } from '../../src/modules/ai/crosscheck'
import type { ResearchSource } from '../../src/modules/ai/research'
import type { WebPage } from '../../src/modules/ai/webpage'
import type { SearchHit } from '../../src/modules/ai/websearch'

const CISA = 'https://www.cisa.gov/known-exploited-vulnerabilities-catalog'
const BLOG = 'https://someblog.example.com/kev-update'
const topic = 'CISA Known Exploited Vulnerabilities catalog update'
const sources: ResearchSource[] = [
  { title: 'KEV catalog', url: CISA, kind: 'government' },
  { title: 'KEV update', url: BLOG, kind: 'other' },
]

const page = (url: string, text: string): WebPage => ({
  status: 'ok',
  url,
  finalUrl: url,
  title: 'CISA Known Exploited Vulnerabilities',
  text,
  fullText: text,
  links: [],
})
const hit = (url: string): SearchHit => ({ title: 'CISA known exploited vulnerabilities catalog', url, snippet: '', engine: 'bing' })

function deps(pages: Record<string, string>, judge?: CrossCheckDeps['judge']): CrossCheckDeps & { judged: string[] } {
  const judged: string[] = []
  return {
    judged,
    search: async () => Object.keys(pages).map(hit),
    read: async (url) => page(url, pages[url] ?? ''),
    judge: async (claim, passage) => {
      judged.push(claim)
      return judge ? judge(claim, passage) : null
    },
  }
}

describe('crossCheckArticle', () => {
  it('a second site with the same figures corroborates a claim; the cited site itself does not count', async () => {
    const content = `The CISA KEV catalog now lists 1,484 vulnerabilities known to be exploited ([someblog.example.com](${BLOG})).`
    const d = deps({
      // Same host as the citation: never counts as independent.
      'https://someblog.example.com/other': 'CISA known exploited vulnerabilities catalog has 1,484 entries.',
      'https://news.example.org/kev': 'The CISA known exploited vulnerabilities catalog has grown to 1,484 entries this week.',
    })
    const r = await crossCheckArticle({ topic, content, sources, deps: d })
    expect(r.claims).toEqual([expect.objectContaining({ status: 'CORROBORATED', url: 'https://news.example.org/kev' })])
    expect(r.blocking).toEqual([])
    expect(r.rows[0]).toMatchObject({ stage: 'crosscheck', status: 'VERIFIED', confidence: 'HIGH' })
  })

  it('a page stating different figures is judged by the local model; a contradiction blocks', async () => {
    const content = `CISA added 245 entries in 2026, bringing the KEV catalog to 1,484 entries ([cisa.gov](${CISA})).`
    const d = deps(
      { 'https://news.example.org/kev': 'CISA known exploited vulnerabilities: 312 entries were added in 2026; total 1,484.' },
      async () => ({ verdict: 'contradicts', why: 'the page says 312 were added' }),
    )
    const r = await crossCheckArticle({ topic, content, sources, deps: d })
    expect(d.judged).toHaveLength(1)
    expect(r.claims[0]).toMatchObject({ status: 'CONTRADICTED', why: 'the page says 312 were added' })
    expect(r.blocking).toEqual(['cross-check: 1 claim(s) contradicted by another source'])
    expect(r.problems[0]).toMatch(/another source states otherwise \(the page says 312 were added\)/)
    expect(withCrossCheck({ status: 'PASS' as const, reasons: [] }, r)).toMatchObject({
      status: 'NEEDS_REVISION',
      reasons: r.blocking,
    })
  })

  it('a claim only on its primary (government) page is SINGLE_SOURCE and does not block', async () => {
    const content = `The catalog lists 1,484 vulnerabilities that agencies must fix under BOD 22-01 ([cisa.gov](${CISA})).`
    const r = await crossCheckArticle({ topic, content, sources, deps: deps({}) })
    expect(r.claims[0]).toMatchObject({ status: 'SINGLE_SOURCE' })
    expect(r.rows[0]).toMatchObject({ status: 'VERIFIED', confidence: 'MEDIUM' })
    expect(r.blocking).toEqual([])
  })

  it('an article mostly resting on unconfirmed secondary pages is held, with fixes for the writer', async () => {
    const content = [
      `The blog counts 1,484 entries in the KEV catalog ([someblog.example.com](${BLOG})).`,
      `It says 245 entries were added this year ([someblog.example.com](${BLOG})).`,
      `And that 37% are in network devices ([someblog.example.com](${BLOG})).`,
    ].join('\n\n')
    const r = await crossCheckArticle({ topic, content, sources, deps: deps({}) })
    expect(r.claims.map((c) => c.status)).toEqual(['NOT_FOUND', 'NOT_FOUND', 'NOT_FOUND'])
    expect(r.blocking).toEqual(['cross-check: only 0 of 3 claims confirmed by a primary page or a second site'])
    expect(r.problems).toHaveLength(3)
    expect(r.problems[0]).toMatch(/attribute it to its source in the sentence or remove it/)
  })

  it('unsourced claims are left to the review (not looked up)', async () => {
    const r = await crossCheckArticle({ topic, content: 'The KEV catalog lists 1,484 entries.', sources, deps: deps({}) })
    expect(r.claims).toEqual([])
    expect(withCrossCheck({ status: 'PASS' as const, reasons: [] }, r)).toEqual({ status: 'PASS', reasons: [] })
  })
})
