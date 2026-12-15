/**
 * End-to-end check of the publishing workflow (docs/content-rules.md): runs
 * generateArticle with scripted model replies and asserts what the quality
 * gate does — publish, hold as DRAFT, or fail the job.
 */
jest.mock('../../src/config/database', () => ({
  prisma: {
    category: { findUnique: jest.fn(async () => ({ id: 'cat1' })) },
    campaignItem: { findUnique: jest.fn(async () => null) },
    post: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: { data: { slug: string; status: string } }) => ({
        id: 'post1',
        slug: data.slug,
        status: data.status,
      })),
    },
    generationLog: { create: jest.fn(async () => ({})) },
  },
}))
jest.mock('../../src/modules/ai/providers', () => ({ generate: jest.fn() }))
jest.mock('../../src/modules/ai/research', () => ({
  ...jest.requireActual('../../src/modules/ai/research'),
  researchTopic: jest.fn(),
}))
jest.mock('../../src/modules/ai/image.service', () => ({ findCoverImage: jest.fn(async () => null) }))
jest.mock('../../src/modules/ai/links', () => ({
  ...jest.requireActual('../../src/modules/ai/links'),
  verifyLinks: jest.fn(async (md: string) => md), // no network in tests
}))
jest.mock('../../src/modules/revalidation/revalidation.service', () => ({
  triggerRevalidation: jest.fn(async () => undefined),
  postPaths: jest.fn(() => []),
}))

import { prisma } from '../../src/config/database'
import { generate } from '../../src/modules/ai/providers'
import { researchTopic, type FactSheet } from '../../src/modules/ai/research'
import { generateArticle } from '../../src/modules/ai/ai.service'

const NIST = 'https://www.nist.gov/news-events/news/2024/08/fips'
const NCSC = 'https://www.ncsc.gov.uk/guidance/pqc-migration-timelines'
const sheet: FactSheet = {
  articleType: 'explainer',
  facts: [
    { claim: 'NIST finalised FIPS 203, 204 and 205 in August 2024.', source: NIST },
    { claim: 'The NCSC sets migration milestones for 2028, 2031 and 2035.', source: NCSC },
    { claim: 'ML-KEM is the main standard for key establishment.', source: NIST },
  ],
  sources: [
    { title: 'NIST FIPS', url: NIST },
    { title: 'NCSC timelines', url: NCSC },
  ],
  misconceptions: [],
  uncertainties: [],
}

const filler = 'It explains what changes for engineering teams, which systems to inventory first, and how to plan the migration without breaking existing clients or partners.'
const okSection = (h2: string) =>
  `## ${h2}\n\nNIST finalised its first post-quantum standards in August 2024 ([NIST](${NIST})), and the UK's NCSC has published migration milestones ([NCSC](${NCSC})). ${filler} ${filler}`

type Script = { intro?: string; section?: (h2: string) => string; scores?: Record<string, unknown> }
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
const goodScores = {
  originality: 4,
  accuracy: 5,
  searchIntent: 5,
  readability: 4,
  transparency: 5,
  practicalValue: 4,
  unsupportedClaims: [],
  uncertainties: [],
}

function scriptModel(s: Script = {}) {
  ;(generate as jest.Mock).mockImplementation(async (req: { system?: string; messages: Array<{ content: string }> }) => {
    const system = req.system ?? ''
    const prompt = req.messages[0]!.content
    const reply = (text: string) => ({ text, provider: 'anthropic', model: 'test-model', usage })
    if (system.includes('SEO content strategist'))
      return reply(JSON.stringify({ h1: 'Post-Quantum Crypto Explained', sections: [{ h2: 'What changed', h3s: [] }, { h2: 'What to do next', h3s: [] }], faqs: [] }))
    if (system.includes('strict technology editor')) return reply(JSON.stringify(s.scores ?? goodScores))
    if (system.includes('SEO specialist'))
      return reply(JSON.stringify({ metaTitle: 'Post-Quantum Crypto Explained', metaDescription: 'What changed and what to do next.', keywords: ['pqc'], excerpt: 'What changed.' }))
    const h2 = prompt.match(/^## (.+)$/m)?.[1]
    if (h2) return reply((s.section ?? okSection)(h2))
    return reply(s.intro ?? `Post-quantum cryptography is now standardised ([NIST](${NIST})). ${filler}`)
  })
}

const run = () =>
  generateArticle({ topic: 'post-quantum cryptography', categoryId: 'cat1', authorId: 'u1', autoPublish: true })
const created = () => (prisma.post.create as jest.Mock).mock.calls.at(-1)?.[0]?.data

beforeEach(() => {
  jest.clearAllMocks()
  ;(researchTopic as jest.Mock).mockResolvedValue({ sheet, cost: 0, searches: 3, model: 'test-model' })
})

describe('publishing workflow', () => {
  it('publishes a researched, sourced, complete article', async () => {
    scriptModel()
    await expect(run()).resolves.toMatchObject({ status: 'PUBLISHED' })
    expect(created().content).toContain('## Sources')
  })

  it('fails the job on refusal text — nothing is saved', async () => {
    scriptModel({ section: (h2) => `## ${h2}\n\nI don't have reliable information about this product. ${filler} ${filler}` })
    await expect(run()).rejects.toThrow(/Quality gate rejected/)
    expect(prisma.post.create).not.toHaveBeenCalled()
  })

  it('fails the job when a planned section is missing (incomplete output)', async () => {
    scriptModel({ section: (h2) => (h2 === 'What to do next' ? '' : okSection(h2)) })
    await expect(run()).rejects.toThrow(/missing section/)
    expect(prisma.post.create).not.toHaveBeenCalled()
  })

  it('holds an article with an unsupported statistic as DRAFT', async () => {
    scriptModel({ section: (h2) => `${okSection(h2)}\n\nAbout 64% of companies have started migrating.` })
    await expect(run()).resolves.toMatchObject({ status: 'DRAFT' })
    expect(created().publishedAt).toBeNull()
  })

  it('holds an article citing a source the research never found (fabricated citation) as DRAFT', async () => {
    scriptModel({ section: (h2) => `${okSection(h2)} See also [this report](https://fake-research.example.com/pqc).` })
    await expect(run()).resolves.toMatchObject({ status: 'DRAFT' })
  })

  it('holds an article as DRAFT when research is unavailable', async () => {
    ;(researchTopic as jest.Mock).mockResolvedValue({ sheet: null, unavailableReason: 'no key', cost: 0, searches: 0, model: 'm' })
    scriptModel()
    await expect(run()).resolves.toMatchObject({ status: 'DRAFT' })
  })

  it('holds an article as DRAFT when the editorial checklist finds unsupported claims', async () => {
    scriptModel({ scores: { ...goodScores, accuracy: 2, unsupportedClaims: ['a', 'b', 'c'] } })
    await expect(run()).resolves.toMatchObject({ status: 'DRAFT' })
  })
})

import { scheduledPostBlockers } from '../../src/modules/scheduler/jobs/publishScheduled.job'

describe('scheduled publishing', () => {
  it('re-checks AI posts before they go live; human posts are not gated', () => {
    expect(scheduledPostBlockers({ isAIGenerated: false, content: 'Opinion piece with 40% figures.' })).toEqual([])
    expect(
      scheduledPostBlockers({ isAIGenerated: true, content: `I don't have reliable information about this.` }).join(' '),
    ).toMatch(/refusal/)
    expect(scheduledPostBlockers({ isAIGenerated: true, content: 'Unsourced claim: 50% faster.' }).length).toBeGreaterThan(0)
  })
})
