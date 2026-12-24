import { applyEdits, evidenceFor, flaggedSentences, parseEdits, removeSentences } from '../../src/modules/ai/repair'
import { madeInArticle } from '../../src/modules/ai/review'
import type { FactSheet } from '../../src/modules/ai/research'
import type { VerifiedClaim } from '../../src/modules/ai/factcheck'

const SAM = 'https://www.sammobile.com/news/fridge'
const article = [
  '## What changed',
  '',
  `Samsung's new fridge expands capacity from 640 litres to 702 litres ([sammobile.com](${SAM})). Samsung says SpaceMax insulation is thinner ([sammobile.com](${SAM})).`,
  '',
  '- The fridge ships in March. It costs $3,999 ([sammobile.com](' + SAM + ')).',
  '',
  '## What it means for you',
  '',
  'Check your kitchen space before you buy, and compare it with your current fridge model.',
].join('\n')

describe('patch edits', () => {
  it('parses edits and drops malformed ones (too short to place safely)', () => {
    expect(parseEdits('{"edits":[{"find":"expands capacity from 640 litres","replace":"expands capacity"},{"find":"x","replace":""},{"replace":"y"}]}')).toEqual([
      { find: 'expands capacity from 640 litres', replace: 'expands capacity' },
    ])
    // Truncated JSON: complete entries are kept.
    expect(parseEdits('{"edits":[{"find":"expands capacity from 640 litres","replace":""},{"find":"Samsung says')).toHaveLength(1)
  })

  it('applies exact, unique edits only; deleting a whole bullet leaves no empty bullet', () => {
    const { text, applied } = applyEdits(article, [
      { find: 'from 640 litres to 702 litres', replace: 'to 702 litres' },
      { find: 'The fridge ships in March. It costs $3,999 ([sammobile.com](' + SAM + ')).', replace: '' },
      { find: 'text that is not in the article', replace: 'x' },
      { find: '([sammobile.com](' + SAM + '))', replace: '' }, // appears twice → ambiguous, skipped
    ])
    expect(applied).toBe(2)
    expect(text).toContain('expands capacity to 702 litres')
    expect(text).not.toContain('$3,999')
    expect(text).not.toMatch(/^\s*-\s*$/m)
    expect(text.match(/sammobile\.com\]/g)).toHaveLength(2)
  })
})

describe('safety net', () => {
  const claim = (text: string, missing: string[], verdict: VerifiedClaim['verdict'] = 'not_found'): VerifiedClaim => ({
    text,
    figures: missing,
    urls: [SAM],
    benchmark: false,
    verdict,
    missing,
  })

  it('finds the sentence holding a figure not on its page, and fact-check flagged sentences', () => {
    const flagged = flaggedSentences(article, {
      claims: [claim("Samsung's new fridge expands capacity from 640 litres to 702 litres [sammobile.com]. Samsung says", ['640'])],
      factCheck: [{ claim: 'The fridge ships in March', verdict: 'unsupported', why: 'no date in evidence' }],
      unattributedBenchmarks: [],
    })
    expect(flagged).toEqual([
      `Samsung's new fridge expands capacity from 640 litres to 702 litres ([sammobile.com](${SAM})).`,
      'The fridge ships in March.',
    ])
  })

  it('removes flagged sentences when the article stays complete', () => {
    const out = removeSentences(article, ['The fridge ships in March.'])
    expect(out).not.toBeNull()
    expect(out).not.toContain('ships in March')
    expect(out).toContain('It costs $3,999')
  })

  it('refuses when a section would be left empty or too much is cut', () => {
    expect(removeSentences(article, ['Check your kitchen space before you buy, and compare it with your current fridge model.'])).toBeNull()
    const long = `## A\n\n${'word '.repeat(10)}\n\n## B\n\n${'other '.repeat(40)}`
    expect(removeSentences(long, ['other '.repeat(40).trim()])).toBeNull()
    expect(removeSentences(article, [])).toBeNull()
  })
})

describe('evidence for a flagged claim', () => {
  const sheet = {
    facts: [
      { claim: 'The SpaceMax fridge holds 702 litres', source: SAM, evidence: 'holds 702 litres' },
      { claim: 'Unrelated fact about TVs', source: 'https://news.samsung.com/tv' },
    ],
  } as unknown as FactSheet
  it('uses facts from the cited source first', () => {
    expect(evidenceFor('expands capacity from 640 litres', [SAM], sheet)).toEqual([`The SpaceMax fridge holds 702 litres (quote: "holds 702 litres") — ${SAM}`])
    expect(evidenceFor('anything', [], null)).toEqual([])
  })
})

describe('checklist claims the article actually makes', () => {
  it('matches a claim to one sentence by its words', () => {
    const text = 'Samsung says the fridge holds 702 litres. It ships in March.'
    expect(madeInArticle('the fridge holds 702 litres', text)).toBe(true)
    expect(madeInArticle('LG launched a washing machine with 12 programs', text)).toBe(false)
    expect(madeInArticle('ok', text)).toBe(false)
  })
})
