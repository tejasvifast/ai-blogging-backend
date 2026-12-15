import {
  appendSourcesSection,
  checkArticleQuality,
  clampAtWord,
  decidePublication,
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
  unsupportedClaims: [],
  uncertainties: [],
}
const clean = { hardFailures: [], softFailures: [], externalSources: 3, unsupportedFigures: [] }

describe('decidePublication', () => {
  it('publishes only when researched, clean and well scored', () => {
    expect(decidePublication({ researched: true, report: clean, scores: good }).decision).toBe('publish')
  })
  it('holds as draft when research, scores or sources fall short', () => {
    expect(decidePublication({ researched: false, report: clean, scores: good }).decision).toBe('draft')
    expect(decidePublication({ researched: true, report: clean, scores: null }).decision).toBe('draft')
    expect(
      decidePublication({ researched: true, report: clean, scores: { ...good, accuracy: 2 } }).reasons[0],
    ).toMatch(/accuracy/)
    expect(
      decidePublication({
        researched: true,
        report: clean,
        scores: { ...good, unsupportedClaims: ['a', 'b', 'c'] },
      }).decision,
    ).toBe('draft')
    expect(
      decidePublication({ researched: true, report: { ...clean, softFailures: ['few sources'] }, scores: good })
        .decision,
    ).toBe('draft')
  })
  it('fails on hard failures', () => {
    expect(
      decidePublication({ researched: true, report: { ...clean, hardFailures: ['refusal'] }, scores: good })
        .decision,
    ).toBe('fail')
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
    expect(formatFactSheet(sheet!)).toContain('source: https://www.cisa.gov/quantum')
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
