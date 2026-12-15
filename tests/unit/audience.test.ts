jest.mock('../../src/config/redis', () => ({ redis: { get: jest.fn(), set: jest.fn() } }))

import {
  formatAudienceForPrompt,
  scoreAudience,
  type AudienceInsights,
} from '../../src/modules/analytics/audience.service'
import { ideaInstructions } from '../../src/modules/campaigns/research/types'

const posts = [
  { slug: 'a', title: 'Post A', category: { name: 'Gadgets', slug: 'gadgets' } },
  { slug: 'b', title: 'Post B', category: { name: 'Gadgets', slug: 'gadgets' } },
  { slug: 'c', title: 'Post C', category: { name: 'AI', slug: 'ai' } },
]

describe('scoreAudience', () => {
  it('weights US/UK views 3x and rolls posts up into categories', () => {
    const { posts: p, categories } = scoreAudience(
      [
        { country: 'India', path: '/blog/a', views: 10 },
        { country: 'United States', path: '/blog/c', views: 4 },
        { country: 'United Kingdom', path: '/blog/c?ref=x', views: 1 },
        { country: 'United States', path: '/blog/b', views: 2 },
        { country: 'India', path: '/blog/deleted-post', views: 99 },
        { country: 'United States', path: '/', views: 50 },
      ],
      posts,
    )
    expect(p.map((x) => [x.slug, x.usUkViews, x.otherViews, x.score])).toEqual([
      ['c', 5, 0, 15],
      ['a', 0, 10, 10],
      ['b', 2, 0, 6],
    ])
    expect(categories.map((c) => [c.slug, c.usUkViews, c.otherViews, c.score])).toEqual([
      ['gadgets', 2, 10, 16],
      ['ai', 5, 0, 15],
    ])
  })

  it('returns nothing for no rows', () => {
    expect(scoreAudience([], posts)).toEqual({ posts: [], categories: [] })
  })
})

const insights = (over: Partial<AudienceInsights> = {}): AudienceInsights => ({
  generatedAt: '',
  sources: { ga: true, searchConsole: true },
  posts: [],
  categories: [],
  queries: [],
  hasData: false,
  ...over,
})

describe('formatAudienceForPrompt', () => {
  it('is empty when there is no US/UK signal', () => {
    expect(formatAudienceForPrompt(insights())).toBe('')
    expect(
      formatAudienceForPrompt(
        insights({
          posts: [{ slug: 'a', title: 'A', category: 'X', usUkViews: 0, otherViews: 9, score: 9 }],
        }),
      ),
    ).toBe('')
  })

  it('lists US/UK posts and search queries', () => {
    const text = formatAudienceForPrompt(
      insights({
        posts: [{ slug: 'c', title: 'Post C', category: 'AI', usUkViews: 5, otherViews: 0, score: 15 }],
        queries: [
          { query: 'best ai gadgets', country: 'usa', page: '/x', impressions: 40, clicks: 1, position: 12.3 },
        ],
      }),
    )
    expect(text).toContain('Post C (AI, 5 US/UK views)')
    expect(text).toContain('"best ai gadgets" (USA, 40 impressions')
  })
})

describe('ideaInstructions', () => {
  const req = { seedTopic: 'AI', count: 3, geo: 'US', exclude: [] }

  it('prioritises US/UK readers and includes the audience block when given', () => {
    expect(ideaInstructions(req)).toContain('At least 70% of ideas must be written for US/UK readers')
    expect(ideaInstructions({ ...req, audience: 'WHAT ALREADY WORKS X' })).toContain(
      'WHAT ALREADY WORKS X',
    )
  })
})
