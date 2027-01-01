import {
  checkBenchmarks,
  extractClaims,
  normaliseFigure,
  pageCache,
  verifyClaims,
} from '../../src/modules/ai/factcheck'
import { factCheckPrompt } from '../../src/modules/ai/prompts/factcheck.prompt'

const NIST = 'https://www.nist.gov/news/pqc'
const DELL = 'https://www.dell.com/en-in/shop/xps-16'

const page = (text: string): string => `${text} ${'filler '.repeat(80)}`

describe('normaliseFigure', () => {
  it('normalises currency, percentages, multipliers and versions', () => {
    expect(normaliseFigure('₹2,99,900')).toBe('299900')
    expect(normaliseFigure('19 percent')).toBe('19')
    expect(normaliseFigure('1.5x')).toBe('1.5')
    expect(normaliseFigure('v24.12.0')).toBe('24.12.0')
    expect(normaliseFigure('3 hours')).toBeNull() // bare single digit: too common to verify
  })
})

describe('extractClaims', () => {
  const md = [
    'Intro without numbers.',
    `Dell lists the XPS 16 at about ₹2,78,550 ([Dell India](${DELL})).`,
    '- Battery: 99.5Wh, the largest allowed on flights',
    `| Model | Price |\n|---|---|\n| XPS 16 | ₹2,78,550 |\n\nSource: [Dell](${DELL})`,
    '```\nconst x = 99%\n```',
    `## Sources\n\n- [NIST 2024 report](${NIST})`,
  ].join('\n\n')

  it('finds figure-bearing paragraphs, list items and table rows; skips code and Sources', () => {
    const claims = extractClaims(md)
    expect(claims.map((c) => c.figures)).toEqual([['278550'], ['99.5'], ['278550']])
    expect(claims[0]!.urls).toEqual([DELL])
    expect(claims[1]!.urls).toEqual([]) // unsourced list item
  })

  it('treats counts and dates as claims ("63 languages", "3,000 cells", "December 9, 2026")', () => {
    const claims = extractClaims(
      `Meet translates speech across 63 languages ([Google](${NIST})). Sheets fills up to 3,000 cells. It launched on December 9, 2026. It took 10 years.`,
    )
    expect(claims[0]!.figures.sort()).toEqual(['2026', '3000', '63'])
  })

  it('ignores numbers inside link URLs', () => {
    expect(extractClaims(`See [the docs](https://example.com/v2/page-2024-99%).`)).toEqual([])
  })
})

describe('verifyClaims', () => {
  const claims = extractClaims(
    [
      `Dell lists it at about ₹2,78,550 ([Dell India](${DELL})).`,
      `NIST says 14% of agencies have migrated ([NIST](${NIST})).`,
      `It is 45% cheaper ([Blocked](https://blocked.example.com/a)).`,
      'It has 512GB of storage.',
    ].join('\n\n'),
  )

  it('labels claims verified, not_found, unverifiable or unsourced — never trusting HTTP 200 alone', async () => {
    const fetchPage = pageCache(
      new Map([
        [DELL, page('Dell XPS 16 price ₹ 2,78,550 incl. GST')],
        [NIST, page('NIST released three standards in 2024')], // 14 isn't on the page
      ]),
      (async () => new Response('', { status: 403 })) as unknown as typeof fetch,
    )
    const out = await verifyClaims(claims, fetchPage)
    expect(out.map((c) => c.verdict)).toEqual(['verified', 'not_found', 'unverifiable', 'unsourced'])
    expect(out[1]!.missing).toEqual(['14'])
  })

  it('reports dead sources', async () => {
    const fetchPage = pageCache(new Map(), (async () => new Response('', { status: 404 })) as unknown as typeof fetch)
    const [first] = await verifyClaims(claims.slice(0, 1), fetchPage)
    expect(first!.verdict).toBe('dead_link')
  })
})

describe('checkBenchmarks', () => {
  it('flags performance comparisons without a link or without saying who measured them', () => {
    const flagged = checkBenchmarks(
      [
        'Bun is 3x faster than Node.',
        'It is 40% faster in practice ([blog](https://x.dev/a)).',
        "In Bun's own benchmark on a Linux x64 server, startup took 5.1 ms ([Bun](https://bun.com/blog)).",
      ].join('\n\n'),
    )
    expect(flagged).toHaveLength(2)
    expect(flagged[0]).toMatch(/3x faster/)
  })
})

describe('factCheckPrompt', () => {
  it("gives the judge today's date, so sourced events after its training cutoff aren't called future", () => {
    const [msg] = factCheckPrompt({
      topic: 'Nest end of support',
      claims: [{ text: 'The Nest app retires on January 25, 2027', urls: [] }],
      evidence: 'x',
      now: new Date('2027-01-01T12:00:00Z'),
    })
    expect(msg!.content).toMatch(/^Today's date is January 1, 2027\./)
    expect(msg!.content).toMatch(/Never judge a claim by whether its date seems to be in the future/)
  })
})
