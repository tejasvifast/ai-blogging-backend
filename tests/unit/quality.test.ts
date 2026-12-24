import {
  appendSourcesSection,
  checkArticleQuality,
  checkCompleteness,
  clampAtWord,
  decideReview,
  type EditorialScores,
} from '../../src/modules/ai/quality'
import { formatFactSheet, normaliseFactSheet } from '../../src/modules/ai/research'

const sourced =
  'NIST finalised FIPS 203 in 2024 ([NIST](https://csrc.nist.gov/pubs/fips/203/final)). See also [CISA](https://www.cisa.gov/quantum).'

describe('checkArticleQuality', () => {
  it('passes a sourced article', () => {
    const r = checkArticleQuality(sourced)
    expect(r.hardFailures).toEqual([])
    expect(r.softFailures).toEqual([])
    expect(r.externalSources).toBe(2)
  })

  it('hard-fails refusal text, invented experience and placeholders', () => {
    expect(
      checkArticleQuality("I don't have reliable information about this product.").hardFailures[0],
    ).toMatch(/refusal/)
    expect(checkArticleQuality('I spent forty minutes at my nephew’s game.').hardFailures[0]).toMatch(
      /first-person/,
    )
    expect(checkArticleQuality('In our testing the battery lasted all day.').hardFailures[0]).toMatch(
      /first-person/,
    )
    expect(checkArticleQuality('The best pick is [Product Name].').hardFailures[0]).toMatch(/placeholder/)
    expect(checkArticleQuality('See [insert link here].').hardFailures[0]).toMatch(/placeholder/)
    // Editorial brackets inside quotes are fine.
    expect(
      checkArticleQuality('It said "[production of Atlas was starting] at its Boston site".').hardFailures,
    ).toEqual([])
  })

  it('soft-fails too few sources and unsourced figures, ignoring code and store links', () => {
    const md = [
      'It is 40% faster.',
      'It costs $499.',
      'Adoption rose 30% this year.',
      '```\nconst x = "100% fine"\n```',
      'Buy it ([Amazon US](https://www.amazon.com/s?k=x)).',
    ].join('\n\n')
    const r = checkArticleQuality(md)
    expect(r.externalSources).toBe(0)
    expect(r.unsupportedFigures).toHaveLength(3)
    expect(r.softFailures).toHaveLength(2)
  })
})

describe('appendSourcesSection', () => {
  const sources = [
    { title: 'FIPS 203', url: 'https://csrc.nist.gov/pubs/fips/203/final' },
    { title: 'Unused', url: 'https://example.com/unused' },
  ]
  it('lists only research sources the article links to', () => {
    const out = appendSourcesSection(sourced, sources)
    expect(out).toContain('## Sources\n\n- [FIPS 203](https://csrc.nist.gov/pubs/fips/203/final)')
    expect(out).not.toContain('example.com/unused')
  })
  it('leaves articles alone when nothing is cited or a Sources section exists', () => {
    expect(appendSourcesSection('No links here.', sources)).toBe('No links here.')
    const withSection = `${sourced}\n\n## Sources\n\n- x`
    expect(appendSourcesSection(withSection, sources)).toBe(withSection)
  })
})

const good: EditorialScores = {
  originality: 4,
  accuracy: 4,
  searchIntent: 5,
  readability: 4,
  transparency: 4,
  practicalValue: 4,
  unsupportedClaims: [],
  uncertainties: [],
}
const clean = { hardFailures: [], softFailures: [], externalSources: 3, unsupportedFigures: [], uncitedLinks: [] }

const verified = [{ text: 'NIST finalised FIPS 203 in 2024', verdict: 'verified' as const }]
const review = (over: Partial<Parameters<typeof decideReview>[0]> = {}) =>
  decideReview({ report: clean, scores: good, claims: verified, unattributedBenchmarks: [], factCheck: [], ...over })

describe('decideReview', () => {
  it('passes only when sources, claims, fact check and checklist are all clear', () => {
    expect(review().status).toBe('PASS')
  })
  it('needs revision when a human must fix or confirm something', () => {
    expect(review({ scores: null }).status).toBe('NEEDS_REVISION')
    expect(review({ scores: { ...good, accuracy: 2 } }).reasons[0]).toMatch(/accuracy/)
    expect(review({ scores: { ...good, unsupportedClaims: ['a', 'b', 'c'] } }).status).toBe('NEEDS_REVISION')
    expect(review({ report: { ...clean, softFailures: ['few sources'] } }).status).toBe('NEEDS_REVISION')
    expect(review({ claims: [{ text: 'It costs ₹9,999', verdict: 'not_found' }] }).reasons.join()).toMatch(/not found/)
    expect(review({ claims: [{ text: 'It has 12GB', verdict: 'unsourced' }] }).status).toBe('NEEDS_REVISION')
    expect(review({ unattributedBenchmarks: ['3x faster'] }).reasons.join()).toMatch(/benchmark/)
    expect(review({ factCheck: null }).reasons.join()).toMatch(/fact-check pass unavailable/)
    expect(review({ factCheck: [{ claim: 'x', verdict: 'overstated', why: 'vendor claim' }] }).status).toBe('NEEDS_REVISION')
  })
  it('never passes when nothing could be checked, or accuracy is only borderline', () => {
    expect(review({ claims: [] }).reasons.join()).toMatch(/no checkable claims/)
    expect(review({ claims: [] }).status).toBe('NEEDS_REVISION')
    expect(review({ scores: { ...good, accuracy: 3 } }).reasons.join()).toMatch(/accuracy 3\/5/)
  })
  it('flags a mostly unreadable source set for manual checking', () => {
    const claims = [...verified, { text: 'a 10%', verdict: 'unverifiable' as const }, { text: 'b 20%', verdict: 'unverifiable' as const }]
    expect(review({ claims }).reasons.join()).toMatch(/couldn't be read/)
  })
  it('fails on unusable text, fabricated citations, or a claim both the source and the fact check contradict', () => {
    expect(review({ report: { ...clean, hardFailures: ['refusal'] } }).status).toBe('FAIL')
    expect(review({ report: { ...clean, uncitedLinks: ['https://fake.example.com'] } }).status).toBe('FAIL')
    expect(
      review({
        claims: [{ text: 'Sales grew 45% in 2026', verdict: 'not_found' }],
        factCheck: [{ claim: 'Sales grew 45% in 2026', verdict: 'unsupported', why: 'source says 25%' }],
      }).status,
    ).toBe('FAIL')
  })
})

describe('normaliseFactSheet', () => {
  const found = [
    { title: 'NIST FIPS 203', url: 'https://csrc.nist.gov/pubs/fips/203/final' },
    { title: 'CISA', url: 'https://www.cisa.gov/quantum' },
  ]
  const fact = (source: string) => ({ claim: 'A sufficiently long verifiable claim.', source })

  it('keeps only facts whose source came from the search results', () => {
    const sheet = normaliseFactSheet(
      {
        articleType: 'explainer',
        facts: [
          fact('https://csrc.nist.gov/pubs/fips/203/final/'),
          fact('https://www.cisa.gov/quantum'),
          fact('https://csrc.nist.gov/pubs/fips/203/final'),
          fact('https://made-up.example.com/page'),
        ],
        uncertainties: ['FIPS 206 timing'],
      },
      found,
    )
    expect(sheet?.facts).toHaveLength(3)
    expect(sheet?.sources.map((s) => s.title)).toEqual(['NIST FIPS 203', 'CISA'])
    expect(formatFactSheet(sheet!)).toContain('cite as ([cisa.gov](https://www.cisa.gov/quantum))')
  })

  it('rejects sheets with too few verifiable facts or bad input', () => {
    expect(normaliseFactSheet({ facts: [fact('https://www.cisa.gov/quantum')] }, found)).toBeNull()
    expect(normaliseFactSheet(null, found)).toBeNull()
    expect(
      normaliseFactSheet({ articleType: 'rant', facts: [1, 2, 3].map(() => fact(found[1]!.url)) }, found)
        ?.articleType,
    ).toBe('explainer')
  })
})

describe('clampAtWord', () => {
  it('cuts at a word boundary without trailing punctuation', () => {
    expect(clampAtWord('Short title', 60)).toBe('Short title')
    expect(clampAtWord('Post-quantum cryptography, explained for busy engineering teams today', 40)).toBe(
      'Post-quantum cryptography, explained for',
    )
  })
})

describe('stricter gate', () => {
  it('holds back a single unsourced statistic', () => {
    const r = checkArticleQuality(`${sourced}\n\nAdoption grew 37% last year.`)
    expect(r.softFailures).toEqual(['1 paragraphs state figures without a linked source'])
  })

  it('flags links the research never found as possible fabricated citations', () => {
    const md = `${sourced}\n\nSee [this study](https://made-up-journal.example.com/ai-2026).`
    const r = checkArticleQuality(md, {
      allowedSources: ['https://csrc.nist.gov/pubs/fips/203/final/', 'https://www.cisa.gov/quantum'],
    })
    expect(r.uncitedLinks).toEqual(['https://made-up-journal.example.com/ai-2026'])
    expect(r.softFailures.at(-1)).toMatch(/possible fabricated citations/)
  })

  it('treats missing, empty or truncated sections as incomplete', () => {
    const intro = 'This article explains post-quantum cryptography and what teams should do next, with sources for every single claim we make in this guide.'
    const body = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ') + '.'
    const complete = `${intro}\n\n## What changed\n\n${body(60)}\n\n## What to do\n\n${body(60)}`
    expect(checkCompleteness(complete, ['What changed', 'What to do'])).toEqual([])
    expect(checkCompleteness(complete, ['What changed', 'Costs'])).toEqual(['missing section "Costs"'])
    expect(checkCompleteness(`${intro}\n\n## What changed\n\nToo short.`, ['What changed'])[0]).toMatch(/nearly empty/)
    expect(checkCompleteness(`${complete} and then the model stopped mid`, [])).toEqual([
      'article ends mid-sentence (truncated output)',
    ])
    expect(checkArticleQuality(complete, { expectedH2s: ['Missing'] }).hardFailures).toEqual([
      'missing section "Missing"',
    ])
  })
})
