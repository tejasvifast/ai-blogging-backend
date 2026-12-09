import { dedupeTopics, isNearDuplicate } from '../../src/modules/campaigns/research/research.service'
import { normaliseTopics } from '../../src/modules/campaigns/research/types'

const topic = (title: string) => ({ title, angle: 'Some angle text', sources: [] })

describe('isNearDuplicate', () => {
  it('matches identical slugs and light paraphrases', () => {
    expect(isNearDuplicate('Best EVs in India 2026', 'best EVs in india 2026!')).toBe(true)
    expect(isNearDuplicate('The Best EVs in India for 2026', 'Best EVs India 2026')).toBe(true)
  })

  it('keeps genuinely different titles', () => {
    expect(isNearDuplicate('Best EVs in India 2026', 'How EV subsidies changed in Delhi')).toBe(false)
  })
})

describe('dedupeTopics', () => {
  it('drops duplicates within the batch and against existing titles', () => {
    const out = dedupeTopics(
      [topic('EV charging costs explained'), topic('EV Charging Costs, Explained'), topic('Tata vs MG: which EV?'), topic('Old post title')],
      ['Old post title'],
    )
    expect(out.map((t) => t.title)).toEqual(['EV charging costs explained', 'Tata vs MG: which EV?'])
  })
})

describe('normaliseTopics', () => {
  it('keeps valid ideas, drops junk and non-http sources', () => {
    const out = normaliseTopics({
      topics: [
        { title: 'A real title here', angle: 'Covers the thing', whyTrending: 'Searches up 300%', sources: [{ title: 'News', url: 'https://x.com/a' }, 'javascript:alert(1)', 'https://y.com'] },
        { title: 'x', angle: 'too short title' },
        { angle: 'missing title' },
      ],
    })
    expect(out).toEqual([
      { title: 'A real title here', angle: 'Covers the thing', whyTrending: 'Searches up 300%', sources: [{ title: 'News', url: 'https://x.com/a' }, { url: 'https://y.com' }] },
    ])
  })
})
