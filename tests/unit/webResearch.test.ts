/**
 * Web research (ai/webpage.ts, ai/websearch.ts, ai/research.web.ts) and claim records
 * (ai/claims.ts): pages are read with dates and links, search results are only leads,
 * facts need a quote found on an opened page, and every claim gets a status.
 */
jest.mock('../../src/modules/ai/providers', () => ({ generate: jest.fn() }))
jest.mock('../../src/modules/ai/providers/local.provider', () => ({ chatWithTools: jest.fn() }))
jest.mock('../../src/modules/ai/websearch', () => ({
  ...jest.requireActual('../../src/modules/ai/websearch'),
  searchWeb: jest.fn(async () => []),
  resolveNewsHit: jest.fn(async () => null),
}))
jest.mock('../../src/modules/ai/webpage', () => ({
  ...jest.requireActual('../../src/modules/ai/webpage'),
  readPage: jest.fn(),
}))

import { articleClaimStatus, researchClaimRows } from '../../src/modules/ai/claims'
import type { VerifiedClaim } from '../../src/modules/ai/factcheck'
import { generate } from '../../src/modules/ai/providers'
import { chatWithTools } from '../../src/modules/ai/providers/local.provider'
import { decideReview, overlap, readabilityIssues } from '../../src/modules/ai/quality'
import { assessResearch } from '../../src/modules/ai/research'
import { cleanTopic, isOutdated, isRelevant, plausibleConflict, rankCandidates, researchTopicWeb, topicTerms } from '../../src/modules/ai/research.web'
import { classifySource, parseHtml, readPage, type WebPage } from '../../src/modules/ai/webpage'
import { parseBingRss, parseGoogleNewsRss, searchEngine, searchWeb } from '../../src/modules/ai/websearch'

const NOW = new Date('2026-12-23T00:00:00Z')

describe('reading a page', () => {
  const html = `<html><head><title>Ignored</title>
    <script type="application/ld+json">{"@graph":[{"@type":"NewsArticle","headline":"Node.js 24.11.0 released","datePublished":"2026-12-10T08:00:00Z","dateModified":"2026-12-11T09:00:00Z","author":[{"name":"Jane Doe"}],"publisher":{"name":"Node.js"}}]}</script>
    </head><body><nav>Menu Home Blog</nav><article><h1>Node.js 24.11.0 released</h1>
    <p>${'Node.js 24.11.0 is a long-term support release with security fixes and updated dependencies. '.repeat(8)}</p>
    <p>See the <a href="https://github.com/nodejs/node/blob/main/doc/changelogs/CHANGELOG_V24.md">changelog</a> and
    <a href="https://twitter.com/nodejs">our X account</a> and <a href="/en/about">about</a>.</p></article></body></html>`

  it('extracts the article text, dates, author, publisher and outbound reference links', () => {
    const page = parseHtml(html, 'https://nodejs.org/en/blog/release/v24.11.0')
    expect(page.title).toBe('Node.js 24.11.0 released')
    expect(page.publishedAt).toBe('2026-12-10T08:00:00.000Z')
    expect(page.modifiedAt).toBe('2026-12-11T09:00:00.000Z')
    expect(page.author).toBe('Jane Doe')
    expect(page.siteName).toBe('Node.js')
    expect(page.text).toContain('long-term support release')
    expect(page.text).not.toContain('Menu Home')
    // Same-site and social links are not references.
    expect(page.links.map((l) => l.url)).toEqual(['https://github.com/nodejs/node/blob/main/doc/changelogs/CHANGELOG_V24.md'])
  })

  it('falls back to meta tags and ignores impossible dates', () => {
    const page = parseHtml(
      `<html><head><meta property="article:published_time" content="2031-01-01"><meta name="author" content="A. Writer"><meta property="og:site_name" content="Example"></head><body><p>${'text '.repeat(200)}</p></body></html>`,
      'https://example.com/a',
    )
    expect(page.publishedAt).toBeUndefined() // in the future
    expect(page.author).toBe('A. Writer')
    expect(page.siteName).toBe('Example')
  })

  it('classifies sources: government, standards, research, official, news, other', () => {
    expect(classifySource('https://www.cisa.gov/news')).toBe('government')
    expect(classifySource('https://www.meity.gov.in/x')).toBe('government')
    expect(classifySource('https://www.rfc-editor.org/rfc/rfc9114')).toBe('standards')
    expect(classifySource('https://arxiv.org/abs/2401.00001')).toBe('research')
    expect(classifySource('https://developers.cloudflare.com/realtime', { officialHosts: ['blog.cloudflare.com'] })).toBe('official')
    expect(classifySource('https://github.com/nodejs/node/releases', { topic: 'Node.js 24 LTS' })).toBe('official')
    expect(classifySource('https://arstechnica.com/a', { topic: 'Ars Technica layoffs' })).toBe('news')
    expect(classifySource('https://random-blog.example/x', { topic: 'Node.js 24' })).toBe('other')
  })
})

describe('search results are leads', () => {
  it('parses Bing RSS and drops Bing self-links', () => {
    const hits = parseBingRss(
      `<rss><channel><item><title>Bing</title><link>http://www.bing.com:80/search?q=x</link></item><item><title>Node.js 24.11.0</title><link>https://nodejs.org/en/blog/release/v24.11.0</link><description>Notable changes</description></item></channel></rss>`,
    )
    expect(hits).toEqual([{ title: 'Node.js 24.11.0', url: 'https://nodejs.org/en/blog/release/v24.11.0', snippet: 'Notable changes', engine: 'bing' }])
  })

  it('parses Google News publisher and date (the wrapped link is resolved before reading)', () => {
    const [hit] = parseGoogleNewsRss(
      `<rss><channel><item><title>Cloudflare explains outage - The Register</title><link>https://news.google.com/rss/articles/CBMi</link><pubDate>Fri, 18 Dec 2026 16:52:55 GMT</pubDate><source url="https://www.theregister.com">The Register</source></item></channel></rss>`,
    )
    expect(hit).toMatchObject({ title: 'Cloudflare explains outage', publisher: 'The Register', publishedAt: '2026-12-18T16:52:55.000Z', snippet: 'https://www.theregister.com' })
  })

  it('a failing engine returns nothing instead of failing research', async () => {
    const actual = jest.requireActual('../../src/modules/ai/websearch') as typeof import('../../src/modules/ai/websearch')
    const down = (async () => new Response('', { status: 429 })) as unknown as typeof fetch
    await expect(actual.searchEngine('bing', 'x', { fetchImpl: down, cache: null })).resolves.toEqual([])
    expect(searchEngine).toBe(actual.searchEngine)
  })
})

describe('research loop helpers', () => {
  it('needs the page to mention the topic', () => {
    const terms = topicTerms('How Cloudflare built UDP flood protection')
    expect(terms).toEqual(expect.arrayContaining(['cloudflare', 'udp', 'flood', 'protection']))
    expect(isRelevant('Cloudflare blocks a UDP flood at the edge', terms)).toBe(true)
    expect(isRelevant('A recipe for banana bread', terms)).toBe(false)
  })

  it('ignores feed labels and generic words: a Champagne infographic is not about Samsung AI TVs', () => {
    const topic = '[Infographic] From Smart TV to AI Screens: Samsung Opens a New Chapter for Television'
    expect(cleanTopic(topic)).toBe('From Smart TV to AI Screens: Samsung Opens a New Chapter for Television')
    const terms = topicTerms(topic)
    expect(terms).not.toContain('infographic')
    expect(isRelevant('Recent infographics: Champagne exports from France; smart New Year resolutions', terms)).toBe(false)
    expect(isRelevant('Samsung AI TV screens: the next chapter for television after the smart TV', terms)).toBe(true)
  })

  it('reads primary sources first, at most two pages per site', () => {
    const c = (url: string, kind: 'official' | 'news' | 'other', from: 'seed' | 'search' = 'search') => ({ url, title: url, kind, from })
    const ranked = rankCandidates(
      [c('https://blog.x/a', 'other'), c('https://news.example/1', 'news'), c('https://docs.acme.dev/1', 'official'), c('https://docs.acme.dev/2', 'official'), c('https://docs.acme.dev/3', 'official')],
      [],
    )
    expect(ranked.map((r) => r.url)).toEqual(['https://docs.acme.dev/1', 'https://docs.acme.dev/2', 'https://news.example/1', 'https://blog.x/a'])
  })

  it('drops time-sensitive facts from old pages, keeps timeless ones', () => {
    const old = { title: '', url: 'https://a.com', publishedAt: '2024-01-01T00:00:00Z' }
    expect(isOutdated({ claim: 'It costs $10', source: 'https://a.com', kind: 'price' }, old, NOW)).toBe(true)
    expect(isOutdated({ claim: 'It was founded in 2009', source: 'https://a.com', kind: 'date' }, old, NOW)).toBe(false)
    expect(isOutdated({ claim: 'It costs $10', source: 'https://a.com', kind: 'price' }, { ...old, publishedAt: '2026-10-01T00:00:00Z' }, NOW)).toBe(false)
  })

  it('accepts a conflict only between different publishers stating different numbers', () => {
    const a = { claim: 'The plan costs $20 a month', source: 'https://openai.com/pricing' }
    expect(plausibleConflict(a, { claim: 'The plan costs $25 a month', source: 'https://theverge.com/x' })).toBe(true)
    expect(plausibleConflict(a, { claim: 'The plan costs $20 a month', source: 'https://theverge.com/x' })).toBe(false)
    expect(plausibleConflict(a, { claim: 'The plan costs $25', source: 'https://help.openai.com/x' })).toBe(false)
  })
})

describe('researchTopicWeb', () => {
  const page = (url: string, body: string, publishedAt?: string): WebPage => ({
    status: 'ok',
    url,
    finalUrl: url,
    title: `Acme Widget 3 — ${url}`,
    ...(publishedAt ? { publishedAt } : {}),
    text: body,
    fullText: body,
    links: [],
  })
  const PAGES: Record<string, WebPage> = {
    'https://acme.com/blog/widget-3': page('https://acme.com/blog/widget-3', 'Acme Widget 3 ships today with 12 cores and costs $499 in the US. The Acme Widget 3 supports USB4 ports.', '2026-12-01T00:00:00Z'),
    'https://www.theverge.com/acme-widget-3': page('https://www.theverge.com/acme-widget-3', 'The Acme Widget 3 has 12 cores, Acme says. Reviewers note the Widget 3 runs quietly under load.', '2026-12-02T00:00:00Z'),
    'https://arstechnica.com/acme-widget-3': page('https://arstechnica.com/acme-widget-3', 'Acme Widget 3 arrives with USB4 ports and a new fan design. The Widget 3 starts at $499 in the US.', '2026-12-03T00:00:00Z'),
    'https://old.example.com/widget': page('https://old.example.com/widget', 'Acme Widget 3 rumours: the widget may cost $399 at launch.', '2023-01-01T00:00:00Z'),
  }
  const facts: Record<string, Array<{ claim: string; evidence: string; kind: string }>> = {
    'https://acme.com/blog/widget-3': [
      { claim: 'Acme Widget 3 has 12 cores.', evidence: 'Acme Widget 3 ships today with 12 cores and costs $499', kind: 'spec' },
      { claim: 'The Widget 3 supports USB4.', evidence: 'The Acme Widget 3 supports USB4 ports', kind: 'spec' },
      { claim: 'Widget 3 has 64 cores and a GPU.', evidence: 'Widget 3 has 64 cores and a built-in GPU for gaming', kind: 'spec' }, // not on the page
    ],
    'https://www.theverge.com/acme-widget-3': [{ claim: 'Reviewers say the Widget 3 runs quietly.', evidence: 'Reviewers note the Widget 3 runs quietly under load', kind: 'general' }],
    'https://arstechnica.com/acme-widget-3': [
      { claim: 'Widget 3 starts at $499 in the US.', evidence: 'The Widget 3 starts at $499 in the US', kind: 'price' },
      { claim: 'Widget 3 has a new fan design.', evidence: 'Acme Widget 3 arrives with USB4 ports and a new fan design', kind: 'spec' },
    ],
    'https://old.example.com/widget': [{ claim: 'The widget may cost $399.', evidence: 'Acme Widget 3 rumours: the widget may cost $399 at launch', kind: 'price' }],
  }

  beforeEach(() => {
    jest.clearAllMocks()
    ;(readPage as jest.Mock).mockImplementation(async (url: string) => PAGES[url] ?? { ...page(url, ''), status: 'blocked' })
    ;(searchWeb as jest.Mock).mockImplementation(async (_q: string, scope: string) =>
      scope === 'web'
        ? [
            { title: 'Acme Widget 3 review', url: 'https://www.theverge.com/acme-widget-3', snippet: 'A snippet that claims 99 cores', engine: 'bing' },
            { title: 'Widget rumours', url: 'https://old.example.com/widget', snippet: '', engine: 'bing' },
            { title: 'Ars on Widget 3', url: 'https://arstechnica.com/acme-widget-3', snippet: '', engine: 'bing' },
          ]
        : [],
    )
    ;(generate as jest.Mock).mockImplementation(async (req: { messages: Array<{ content: string }> }) => {
      const prompt = req.messages[0]!.content
      const reply = (o: unknown) => ({ text: JSON.stringify(o), provider: 'local', model: 'test', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
      const source = prompt.match(/^Source: (\S+)$/m)?.[1]
      if (source) return reply({ facts: facts[source] ?? [] })
      if (prompt.includes('conflicting values')) return reply({ conflicts: [] })
      return reply({ articleType: 'news', brief: { objective: 'o', audience: 'a', searchIntent: 'what is new in Widget 3', originalValue: 'v', mustAvoid: [] } })
    })
  })

  it('the planner picks pages by number; only quotes found on opened pages become facts', async () => {
    // Round 1: open the official seed (1) and The Verge; a hallucinated number is ignored.
    ;(chatWithTools as jest.Mock)
      .mockResolvedValueOnce({ text: '', toolCalls: [{ name: 'read_page', arguments: { candidate: 1 } }, { name: 'read_page', arguments: { candidate: 99 } }] })
      .mockResolvedValue({ text: '', toolCalls: [{ name: 'finish', arguments: { reason: 'done' } }] })
    const res = await researchTopicWeb({
      topic: 'Acme Widget 3 launch',
      seedSources: [{ title: 'Acme announces Widget 3', url: 'https://acme.com/blog/widget-3', kind: 'official' }],
      now: NOW,
    })
    const claims = res.sheet!.facts.map((f) => f.claim)
    expect(claims).toEqual(expect.arrayContaining(['Acme Widget 3 has 12 cores.', 'Widget 3 starts at $499 in the US.', 'Reviewers say the Widget 3 runs quietly.']))
    // Invented quote dropped; the 2023 price rumour is outdated; the snippet's "99 cores" never appears.
    expect(claims).not.toContain('Widget 3 has 64 cores and a GPU.')
    expect(claims.join(' ')).not.toMatch(/99 cores|\$399/)
    expect(res.rejectedFacts).toEqual([expect.objectContaining({ claim: 'The widget may cost $399.', status: 'OUTDATED' })])
    expect(res.log!.join('\n')).toMatch(/candidate 99 \(not on the list\) — ignored/)
    expect(res.sheet!.sources.find((s) => s.url === 'https://acme.com/blog/widget-3')?.kind).toBe('official')
    expect(assessResearch(res.sheet).sufficient).toBe(true)
  })

  it('skips junk search results, duplicate pages and off-topic facts', async () => {
    const copy = { ...PAGES['https://acme.com/blog/widget-3']!, url: 'https://acme.com/in/blog/widget-3', finalUrl: 'https://acme.com/in/blog/widget-3' }
    ;(readPage as jest.Mock).mockImplementation(async (url: string) => (url === copy.url ? copy : PAGES[url] ?? { ...page(url, ''), status: 'blocked' }))
    ;(searchWeb as jest.Mock).mockImplementation(async (_q: string, scope: string) =>
      scope === 'web'
        ? [
            { title: 'AnyROR land records', url: 'https://anyror.gujarat.gov.in/', snippet: 'Rural land record', engine: 'bing' },
            { title: 'Acme Widget 3 (India)', url: copy.url, snippet: '', engine: 'bing' },
            { title: 'Acme Widget 3 review', url: 'https://www.theverge.com/acme-widget-3', snippet: '', engine: 'bing' },
          ]
        : [],
    )
    facts['https://www.theverge.com/acme-widget-3'] = [
      ...facts['https://www.theverge.com/acme-widget-3']!,
      { claim: 'Champagne exports rose last year.', evidence: 'Reviewers note the Widget 3 runs quietly under load', kind: 'statistic' },
    ]
    ;(chatWithTools as jest.Mock).mockResolvedValue({ text: '', toolCalls: [] })
    const res = await researchTopicWeb({ topic: 'Acme Widget 3 launch', seedSources: [{ title: 'Acme', url: 'https://acme.com/blog/widget-3', kind: 'official' }], now: NOW })
    expect(readPage).not.toHaveBeenCalledWith('https://anyror.gujarat.gov.in/')
    expect(res.log!.join('\n')).toMatch(/acme\.com\/in\/blog\/widget-3: same text as https:\/\/acme\.com\/blog\/widget-3/)
    expect(res.sheet!.facts.map((f) => f.claim)).not.toContain('Champagne exports rose last year.')
    facts['https://www.theverge.com/acme-widget-3']!.pop()
  })

  it('keeps going when the planner cannot call tools (code reads the best candidates)', async () => {
    ;(chatWithTools as jest.Mock).mockRejectedValue(new Error('model down'))
    const res = await researchTopicWeb({ topic: 'Acme Widget 3 launch', seedSources: [{ title: 'Acme', url: 'https://acme.com/blog/widget-3', kind: 'official' }], now: NOW })
    expect(res.fetches).toBeGreaterThanOrEqual(3)
    expect(res.sheet?.facts.length).toBeGreaterThanOrEqual(5)
  })

  it('is insufficient without a primary source, however many news pages agree', async () => {
    ;(chatWithTools as jest.Mock).mockResolvedValue({ text: '', toolCalls: [] })
    const res = await researchTopicWeb({ topic: 'Acme Widget 3 launch', now: NOW })
    const verdict = assessResearch(res.sheet)
    expect(verdict.sufficient).toBe(false)
    expect(verdict.reasons.join()).toMatch(/no primary source|quote-verified|need 3/)
  })
})

describe('claim records', () => {
  const claim = (over: Partial<VerifiedClaim>): VerifiedClaim => ({ text: 'It costs $499', figures: ['499'], urls: ['https://acme.com/a'], benchmark: false, verdict: 'verified', missing: [], ...over })
  const fresh = { title: '', url: 'https://acme.com/a', kind: 'official' as const, publishedAt: '2026-12-01T00:00:00Z' }

  it('maps checks to Verified / Partial / Unsupported / Contradicted / Outdated with confidence', () => {
    expect(articleClaimStatus(claim({}), { claim: 'x', verdict: 'supported', why: '' }, fresh, NOW)).toEqual({ status: 'VERIFIED', confidence: 'HIGH' })
    expect(articleClaimStatus(claim({}), { claim: 'x', verdict: 'overstated', why: 'only in the US' }, fresh, NOW).status).toBe('PARTIAL')
    expect(articleClaimStatus(claim({ verdict: 'unsourced' }), undefined, undefined, NOW).status).toBe('UNSUPPORTED')
    expect(articleClaimStatus(claim({ verdict: 'not_found', missing: ['499'] }), { claim: 'x', verdict: 'unsupported', why: 'page says $599' }, fresh, NOW)).toMatchObject({ status: 'CONTRADICTED', note: 'page says $599' })
    expect(articleClaimStatus(claim({}), undefined, { ...fresh, publishedAt: '2024-03-01T00:00:00Z' }, NOW).status).toBe('OUTDATED')
    expect(articleClaimStatus(claim({ text: 'Founded in 2009', figures: ['2009'] }), undefined, { ...fresh, publishedAt: '2020-03-01T00:00:00Z' }, NOW).status).toBe('VERIFIED')
  })

  it('treats a figure tied to a past year as history, not a stale price', () => {
    const old = { ...fresh, publishedAt: '2015-07-21T00:00:00Z' }
    const status = (text: string) => articleClaimStatus(claim({ text }), undefined, old, NOW).status
    expect(status('In 2012 an $80,000 DARPA grant paid for the cars')).toBe('VERIFIED')
    expect(status('January 13, 2014 | Google will pay $3.2 billion for Nest')).toBe('VERIFIED')
    // No year, a year after the source, or worded as still true: the source's age still counts.
    expect(status('The kit costs $499')).toBe('OUTDATED')
    expect(status('The 2024 model costs $499')).toBe('OUTDATED')
    expect(status('Since 2012 the kit has cost $499')).toBe('OUTDATED')
  })

  it('records research facts with their passage, and rejected ones with why', () => {
    const rows = researchClaimRows(
      { articleType: 'news', facts: [{ claim: 'Widget 3 has 12 cores.', source: 'https://acme.com/a', evidence: 'ships with 12 cores', evidenceVerified: true }], sources: [fresh], misconceptions: [], uncertainties: [] },
      [{ claim: 'It costs $399', source: 'https://old.example.com', status: 'OUTDATED', note: 'source dated 2023-01-01' }],
    )
    expect(rows).toEqual([
      expect.objectContaining({ stage: 'research', status: 'VERIFIED', confidence: 'HIGH', passage: 'ships with 12 cores', sourceDate: fresh.publishedAt }),
      expect.objectContaining({ status: 'OUTDATED', note: 'source dated 2023-01-01' }),
    ])
  })
})

describe('copying, repetition and readability', () => {
  const source = 'Cloudflare Realtime uses a set of STUN servers that sit at the edge of every data centre and answer binding requests from browsers before media flows.'

  it('measures copied wording, ignoring quoted passages', () => {
    expect(overlap(`Intro. ${source}`, source).longestRun).toBeGreaterThanOrEqual(25)
    expect(overlap(`As Cloudflare put it, "${source}"`, source).share).toBe(0)
    expect(overlap('Our own summary of how the edge servers answer browsers quickly before any media starts.', source).share).toBe(0)
  })

  it('flags repeated sentences and run-on prose', () => {
    const s = 'This sentence is repeated in the article twice for no reason at all.'
    expect(readabilityIssues(`${s} Something else here. ${s}`)).toEqual(['1 sentence(s) repeated word for word'])
    const runOn = Array.from({ length: 5 }, (_, i) => `Word ${'word '.repeat(49)}end${i}.`).join(' ')
    expect(readabilityIssues(runOn).join()).toMatch(/very long sentences/)
  })

  it('measures each list item as its own sentence, not the whole list as one', () => {
    const item = (l: number, i: number) => `- **Step ${i}:** Open settings page ${l} and switch option ${i} on for every account you use`
    const lists = [1, 2, 3, 4].map((l) => [1, 2, 3, 4, 5].map((i) => item(l, i)).join('\n')).join('\n\nA short paragraph between lists.\n\n')
    expect(readabilityIssues(lists)).toEqual([])
    // A genuinely long list item still counts.
    const longItems = Array.from({ length: 4 }, (_, i) => `- Item ${i} ${'word '.repeat(50)}end`).join('\n')
    expect(readabilityIssues(longItems).join()).toMatch(/4 very long sentences/)
  })

  it('holds an article whose prices or versions come from old pages', () => {
    const r = decideReview({
      report: { hardFailures: [], softFailures: [], externalSources: 3, unsupportedFigures: [], uncitedLinks: [] },
      scores: { originality: 4, accuracy: 5, searchIntent: 4, readability: 4, transparency: 4, practicalValue: 4, unsupportedClaims: [], uncertainties: [] },
      claims: [{ text: 'x', verdict: 'verified' }],
      unattributedBenchmarks: [],
      factCheck: [{ claim: 'x', verdict: 'supported', why: '' }],
      outdatedClaims: 2,
    })
    expect(r.status).toBe('NEEDS_REVISION')
    expect(r.reasons.join()).toMatch(/18 months old/)
  })
})
