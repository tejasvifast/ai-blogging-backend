/**
 * End-to-end check of the publishing workflow (docs/content-rules.md,
 * TECHSAHI_QUALITY_STANDARDS.md §2): runs generateArticle with scripted model replies and
 * source pages, and asserts the review (PASS / NEEDS_REVISION / FAIL), what is saved, and
 * that nothing goes live without an editor while REQUIRE_EDITOR_APPROVAL is on.
 */
jest.mock('../../src/config/database', () => ({
  prisma: {
    category: { findUnique: jest.fn(async () => ({ id: 'cat1' })) },
    campaignItem: { findUnique: jest.fn(async () => null) },
    post: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: { data: { slug: string; status: string; reviewStatus: string } }) => ({
        id: 'post1',
        slug: data.slug,
        status: data.status,
        reviewStatus: data.reviewStatus,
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
jest.mock('../../src/modules/ai/research.local', () => ({ researchTopicLocal: jest.fn() }))
jest.mock('../../src/modules/ai/research.web', () => ({ researchTopicWeb: jest.fn() }))
jest.mock('../../src/modules/ai/evidence.service', () => ({
  saveSources: jest.fn(async () => new Map()),
  saveClaimRecords: jest.fn(async () => undefined),
}))
jest.mock('../../src/modules/ai/crosscheck', () => ({
  ...jest.requireActual('../../src/modules/ai/crosscheck'),
  crossCheckArticle: jest.fn(async () => ({ claims: [], blocking: [], problems: [], rows: [], log: [] })),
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
import { env } from '../../src/config/env'
import { generate } from '../../src/modules/ai/providers'
import { researchTopic, type FactSheet } from '../../src/modules/ai/research'
import { generateArticle } from '../../src/modules/ai/ai.service'
import { researchTopicLocal } from '../../src/modules/ai/research.local'
import { researchTopicWeb } from '../../src/modules/ai/research.web'
import { saveClaimRecords } from '../../src/modules/ai/evidence.service'
import { crossCheckArticle } from '../../src/modules/ai/crosscheck'

const NIST = 'https://www.nist.gov/news-events/news/2024/08/fips'
const NCSC = 'https://www.ncsc.gov.uk/guidance/pqc-migration-timelines'
const sheet: FactSheet = {
  articleType: 'explainer',
  brief: {
    objective: 'Explain what changed in post-quantum cryptography',
    audience: 'engineering teams',
    searchIntent: 'what to do about post-quantum crypto now',
    originalValue: 'a migration checklist',
    mustAvoid: [],
  },
  facts: [
    { claim: 'NIST finalised FIPS 203, 204 and 205 in August 2024.', source: NIST, evidenceVerified: true },
    { claim: 'The NCSC sets migration milestones for 2028, 2031 and 2035.', source: NCSC, evidenceVerified: true },
    { claim: 'ML-KEM is the main standard for key establishment.', source: NIST, evidenceVerified: true },
  ],
  sources: [
    { title: 'NIST FIPS', url: NIST },
    { title: 'NCSC timelines', url: NCSC },
  ],
  misconceptions: [],
  uncertainties: [],
}

const filler = (about: string) =>
  `This part covers ${about.toLowerCase()} for engineering teams, which systems to inventory first, and how to plan the migration without breaking existing clients or partners. Teams reading about ${about.toLowerCase()} should also note which vendors have shipped support and which still need a roadmap.`
const okSection = (h2: string) =>
  `## ${h2}\n\nNIST finalised its first post-quantum standards in August 2024 ([NIST](${NIST})), and the UK's NCSC has published migration milestones ([NCSC](${NCSC})) for the section on ${h2.toLowerCase()}. ${filler(h2)}`

/** Source pages as the research step read them (the review checks claims against these). */
const pages = new Map([
  [NIST, `NIST released FIPS 203, 204 and 205 in August 2024. Adoption reached 30% of agencies. ${'context '.repeat(80)}`],
  [NCSC, `NCSC milestones: 2028, 2031 and 2035. ${'context '.repeat(80)}`],
])

type Script = {
  intro?: string
  section?: (h2: string) => string
  scores?: Record<string, unknown>
  factCheck?: Array<{ claim: string; verdict: string; why: string }>
  /** Reply to the automatic revision (JSON edits). */
  revision?: string
}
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
    if (system.includes('independent fact checker')) {
      // Default: a verdict for every listed claim, as a working fact checker returns.
      const listed = [...prompt.matchAll(/^\d+\. (.+?)(?: {2}\[cites:.*)?$/gm)].map((m) => m[1]!)
      return reply(JSON.stringify({ findings: s.factCheck ?? listed.map((claim) => ({ claim, verdict: 'supported', why: 'in evidence' })) }))
    }
    if (system.includes('SEO specialist'))
      return reply(JSON.stringify({ metaTitle: 'Post-Quantum Crypto Explained', metaDescription: 'What changed and what to do next.', keywords: ['pqc'], excerpt: 'What changed.' }))
    // The automatic revision returns exact edits (patch mode); by default it rewords one sentence
    // without changing any fact (what was flagged is the mock's job).
    if (prompt.startsWith('An editor checked the article'))
      return reply(s.revision ?? JSON.stringify({ edits: [{ find: 'for the section on what changed.', replace: 'for the section about what changed.' }] }))
    const h2 = prompt.match(/^## (.+)$/m)?.[1]
    if (h2) return reply((s.section ?? okSection)(h2))
    return reply(s.intro ?? `Post-quantum cryptography is now standardised ([NIST](${NIST})). ${filler('the introduction')}`)
  })
}

const run = () =>
  generateArticle({ topic: 'post-quantum cryptography', categoryId: 'cat1', authorId: 'u1', autoPublish: true })
const created = () => (prisma.post.create as jest.Mock).mock.calls.at(-1)?.[0]?.data

const researched = { sheet, pageTexts: pages, cost: 0, searches: 3, fetches: 2, model: 'test-model' }

beforeEach(() => {
  jest.clearAllMocks()
  // These scenarios exercise the full (paid) review; the manual default is tested below.
  ;(env as { AUTO_REVIEW: boolean }).AUTO_REVIEW = true
  ;(researchTopic as jest.Mock).mockResolvedValue(researched)
})

describe('publishing workflow', () => {
  it('a researched, sourced, verified article PASSES but waits for the editor (not published)', async () => {
    scriptModel()
    await expect(run()).resolves.toMatchObject({ status: 'DRAFT' })
    expect(created().reviewStatus).toBe('PASS')
    expect(created().reviews.create).toMatchObject({ status: 'PASS', decidedBy: 'gate' })
    expect(created().publishedAt).toBeNull()
    expect(created().content).toContain('## Sources')
    // Claim records are stored for the research facts and the article's claims.
    expect(saveClaimRecords).toHaveBeenCalledWith('post1', 'research', expect.any(Array), expect.any(Map))
    const articleRows = (saveClaimRecords as jest.Mock).mock.calls.find((c) => c[1] === 'article')![2]
    expect(articleRows.length).toBeGreaterThan(0)
    expect(articleRows.every((r: { status: string }) => r.status === 'VERIFIED')).toBe(true)
  })

  it('AUTO_REVIEW off (default): free checks only — no paid review calls, saved as not reviewed', async () => {
    ;(env as { AUTO_REVIEW: boolean }).AUTO_REVIEW = false
    scriptModel()
    await expect(run()).resolves.toMatchObject({ status: 'DRAFT' })
    const systems = (generate as jest.Mock).mock.calls.map((c) => String(c[0].system ?? ''))
    expect(systems.some((s) => s.includes('independent fact checker'))).toBe(false)
    expect(systems.some((s) => s.includes('strict technology editor'))).toBe(false)
    expect(created().reviewStatus).toBeNull()
    expect(created().reviews.create.reasons.join()).toMatch(/run the full review/)
  })

  it('insufficient research is not retried (no second paid research run)', async () => {
    ;(researchTopic as jest.Mock).mockResolvedValue({ ...researched, sheet: null, unavailableReason: 'too few facts' })
    scriptModel()
    await expect(run()).rejects.toMatchObject({ name: 'GenerationStoppedError', retryable: false })
  })

  it('hybrid: free local research and checks, Claude writes (WRITER_PROVIDER)', async () => {
    const e = env as { DEFAULT_AI_PROVIDER: string; WRITER_PROVIDER: string }
    const saved = { d: e.DEFAULT_AI_PROVIDER, w: e.WRITER_PROVIDER }
    Object.assign(e, { DEFAULT_AI_PROVIDER: 'local', WRITER_PROVIDER: 'anthropic' })
    ;(researchTopicWeb as jest.Mock).mockResolvedValue(researched)
    try {
      scriptModel()
      await run()
      // Local research searches the web (WEB_RESEARCH on by default); never the paid research.
      expect(researchTopicWeb).toHaveBeenCalled()
      expect(researchTopicLocal).not.toHaveBeenCalled()
      expect(researchTopic).not.toHaveBeenCalled()
      const calls = (generate as jest.Mock).mock.calls.map((c) => ({ provider: c[0].provider, system: String(c[0].system ?? '') }))
      expect(calls.find((c) => c.system.includes('SEO content strategist'))?.provider).toBe('anthropic')
      expect(calls.find((c) => c.system.includes('strict technology editor'))?.provider).toBe('local')
      // Every call that isn't writing stays local (the fact-check pass runs only when claims exist).
      expect(calls.filter((c) => c.system.includes('independent fact checker')).every((c) => c.provider === 'local')).toBe(true)
    } finally {
      Object.assign(e, { DEFAULT_AI_PROVIDER: saved.d, WRITER_PROVIDER: saved.w })
    }
  })

  it('the local writer writes one part at a time (the local model serves one request at a time)', async () => {
    const e = env as { DEFAULT_AI_PROVIDER: string; WRITER_PROVIDER: string }
    const saved = { d: e.DEFAULT_AI_PROVIDER, w: e.WRITER_PROVIDER }
    Object.assign(e, { DEFAULT_AI_PROVIDER: 'local', WRITER_PROVIDER: 'local' })
    ;(researchTopicWeb as jest.Mock).mockResolvedValue(researched)
    try {
      scriptModel()
      const scripted = (generate as jest.Mock).getMockImplementation()!
      let open = 0
      let maxOpen = 0
      ;(generate as jest.Mock).mockImplementation(async (req) => {
        maxOpen = Math.max(maxOpen, ++open)
        await new Promise((r) => setTimeout(r, 1))
        open--
        return scripted(req)
      })
      await expect(run()).resolves.toMatchObject({ status: 'DRAFT' })
      expect(maxOpen).toBe(1)
    } finally {
      Object.assign(e, { DEFAULT_AI_PROVIDER: saved.d, WRITER_PROVIDER: saved.w })
    }
  })

  describe('local cross-check after Claude writes', () => {
    const e = env as { DEFAULT_AI_PROVIDER: string; WRITER_PROVIDER: string }
    let saved: { d: string; w: string }
    const blocked = {
      claims: [],
      blocking: ['cross-check: 1 claim(s) contradicted by another source'],
      problems: ['- "NIST finalised FIPS 203 in 2024" — another source states otherwise: https://example.org/x'],
      rows: [{ stage: 'crosscheck', text: 'x', status: 'CONTRADICTED', confidence: 'LOW' }],
      log: [],
    }
    const clean = { claims: [], blocking: [], problems: [], rows: [{ stage: 'crosscheck', text: 'x', status: 'VERIFIED', confidence: 'HIGH' }], log: [] }
    const revisions = () =>
      (generate as jest.Mock).mock.calls.filter((c) => String(c[0].messages[0].content).startsWith('An editor checked the article'))
    beforeEach(() => {
      saved = { d: e.DEFAULT_AI_PROVIDER, w: e.WRITER_PROVIDER }
      Object.assign(e, { DEFAULT_AI_PROVIDER: 'local', WRITER_PROVIDER: 'anthropic' })
      ;(researchTopicWeb as jest.Mock).mockResolvedValue(researched)
    })
    afterEach(() => {
      Object.assign(e, { DEFAULT_AI_PROVIDER: saved.d, WRITER_PROVIDER: saved.w })
      ;(crossCheckArticle as jest.Mock).mockResolvedValue(clean)
    })

    it('a contradicted claim is sent back to Claude, and the fixed article passes', async () => {
      ;(crossCheckArticle as jest.Mock).mockResolvedValueOnce(blocked).mockResolvedValue(clean)
      scriptModel()
      await expect(run()).resolves.toMatchObject({ reviewStatus: 'PASS' })
      expect(revisions()).toHaveLength(1)
      expect(revisions()[0]![0].provider).toBe('anthropic')
      expect(revisions()[0]![0].messages[0].content).toContain('another source states otherwise')
      expect(saveClaimRecords).toHaveBeenCalledWith('post1', 'crosscheck', clean.rows)
    })

    it('a revision that does not improve the review is discarded and stops the rounds', async () => {
      ;(crossCheckArticle as jest.Mock).mockResolvedValue(blocked)
      scriptModel()
      await expect(run()).resolves.toMatchObject({ status: 'DRAFT', reviewStatus: 'NEEDS_REVISION' })
      expect(revisions()).toHaveLength(1)
      expect(created().reviews.create.note).toMatch(/discarded \(it reviewed no better/)
    })

    it('at most two revision rounds (one on the local writer); never passes while blocked', async () => {
      // Round 1 fixes one of two problems (kept); round 2 fixes nothing (discarded) — stop.
      const twoProblems = { ...blocked, problems: [...blocked.problems, '- "ML-KEM is new" — another source states otherwise: https://example.org/y'] }
      ;(crossCheckArticle as jest.Mock).mockResolvedValueOnce(twoProblems).mockResolvedValue(blocked)
      scriptModel()
      await expect(run()).resolves.toMatchObject({ status: 'DRAFT', reviewStatus: 'NEEDS_REVISION' })
      expect(revisions()).toHaveLength(2)
      expect(created().reviews.create.reasons.join()).toMatch(/contradicted by another source/)
      expect(created().content).toContain('for the section about what changed.')

      jest.clearAllMocks()
      ;(researchTopicWeb as jest.Mock).mockResolvedValue(researched)
      ;(crossCheckArticle as jest.Mock).mockResolvedValue(blocked)
      e.WRITER_PROVIDER = 'local'
      scriptModel()
      await run()
      expect(revisions()).toHaveLength(1)
    })

    it('daily auto-publish: a PASS is scheduled for its slot without an editor; a held one stays a draft', async () => {
      const slot = new Date(Date.now() + 3 * 3600e3)
      const daily = () =>
        generateArticle({ topic: 'post-quantum cryptography', categoryId: 'cat1', authorId: 'u1', requireEditor: false, scheduledFor: slot })
      scriptModel()
      await expect(daily()).resolves.toMatchObject({ status: 'SCHEDULED', reviewStatus: 'PASS' })
      expect(created().scheduledFor).toEqual(slot)
      expect(created().publishedAt).toBeNull()

      ;(crossCheckArticle as jest.Mock).mockResolvedValue(blocked)
      await expect(daily()).resolves.toMatchObject({ status: 'DRAFT', reviewStatus: 'NEEDS_REVISION' })
      expect(created().scheduledFor).toBeNull()
    })
  })

  it('re-asks once when the outline JSON is malformed, then writes the article', async () => {
    scriptModel()
    const scripted = (generate as jest.Mock).getMockImplementation()!
    let outlineCalls = 0
    ;(generate as jest.Mock).mockImplementation(async (req: { system?: string }) => {
      if (String(req.system ?? '').includes('SEO content strategist') && ++outlineCalls === 1) {
        return { text: '{"h1": "Post-Quantum "Crypto"", "sections": [', provider: 'anthropic', model: 'test-model', usage }
      }
      return scripted(req)
    })
    await expect(run()).resolves.toMatchObject({ status: 'DRAFT' })
    expect(outlineCalls).toBe(2)
  })

  it('stops before writing when the topic duplicates an existing article', async () => {
    ;(prisma.post.findMany as jest.Mock).mockResolvedValueOnce([{ slug: 'pqc', title: 'Post-quantum cryptography' }])
    scriptModel()
    await expect(run()).rejects.toThrow(/duplicates the existing article/)
    expect(researchTopic).not.toHaveBeenCalled()
    expect(prisma.post.create).not.toHaveBeenCalled()
  })

  it('stops before writing when research is insufficient — nothing is saved', async () => {
    // Two facts from one site: not enough to write from.
    const thin = { ...sheet, facts: sheet.facts.filter((f) => f.source === NIST).slice(0, 2) }
    ;(researchTopic as jest.Mock).mockResolvedValue({ ...researched, sheet: thin })
    scriptModel()
    await expect(run()).rejects.toThrow(/Research insufficient/)
    expect(generate).not.toHaveBeenCalled()
    expect(prisma.post.create).not.toHaveBeenCalled()
  })

  it('a figure the cited source page does not contain is removed (the revision could not fix it) → PASS without it', async () => {
    scriptModel({ section: (h2) => `${okSection(h2)}\n\nAbout 64% of agencies have migrated ([NIST](${NIST})).` })
    await expect(run()).resolves.toMatchObject({ status: 'DRAFT', reviewStatus: 'PASS' })
    expect(created().content).not.toContain('64%')
    expect(created().reviews.create.note).toMatch(/Removed sentences that could not be verified/)
  })

  it('unverifiable claims that make up much of the article are not removed → NEEDS_REVISION', async () => {
    const bad = (h2: string) => `${h2} grew 64% in 2025, 71% in 2026 and 83% in 2027 according to analysts who tracked every migration plan across the sector ([NIST](${NIST})).`
    scriptModel({ section: (h2) => `## ${h2}\n\n${bad(h2)} ${bad(h2 + ' adoption')} ${bad(h2 + ' spending')}\n\n${okSection(h2).split('\n\n')[1]}` })
    await run()
    expect(created().reviewStatus).toBe('NEEDS_REVISION')
    expect(created().content).toContain('64%')
  })

  it('a figure contradicted by both its source and the fact check → FAIL', async () => {
    scriptModel({
      section: (h2) => `${okSection(h2)}\n\nAbout 64% of agencies have migrated ([NIST](${NIST})).`,
      factCheck: [{ claim: 'About 64% of agencies have migrated', verdict: 'unsupported', why: 'NIST says 30%' }],
    })
    await run()
    expect(created().reviewStatus).toBe('FAIL')
    expect(created().status).toBe('DRAFT')
  })

  it('an unattributed benchmark the revision does not fix is removed → PASS without it', async () => {
    scriptModel({ section: (h2) => `${okSection(h2)}\n\nML-KEM is 3x faster than RSA ([NIST](${NIST})).` })
    await run()
    expect(created().reviewStatus).toBe('PASS')
    expect(created().content).not.toContain('3x faster')
  })

  it('a vendor figure attributed in the sentence is not an unattributed benchmark', async () => {
    scriptModel({ section: (h2) => `${okSection(h2)}\n\nNIST says ML-KEM is 3x faster than RSA in its own tests ([NIST](${NIST})).` })
    await run()
    expect(created().reviews.create.reasons.join()).not.toMatch(/benchmark/)
  })

  it('fails the job on refusal text — nothing is saved', async () => {
    scriptModel({ section: (h2) => `## ${h2}\n\nI don't have reliable information about this product. ${filler(h2)}` })
    await expect(run()).rejects.toThrow(/Quality gate rejected/)
    expect(prisma.post.create).not.toHaveBeenCalled()
  })

  it('fails the job when a planned section is missing (incomplete output)', async () => {
    scriptModel({ section: (h2) => (h2 === 'What to do next' ? '' : okSection(h2)) })
    await expect(run()).rejects.toThrow(/missing section/)
    expect(prisma.post.create).not.toHaveBeenCalled()
  })

  it('an unsourced statistic is removed, never published as written', async () => {
    scriptModel({ section: (h2) => `${okSection(h2)}\n\nAbout 64% of companies have started migrating.` })
    await expect(run()).resolves.toMatchObject({ status: 'DRAFT' })
    expect(created().content).not.toContain('64% of companies')
    expect(created().publishedAt).toBeNull()
  })

  it('a citation the research never found (possible fabrication) → FAIL', async () => {
    scriptModel({ section: (h2) => `${okSection(h2)} See also [this report](https://fake-research.example.com/pqc).` })
    await expect(run()).resolves.toMatchObject({ status: 'DRAFT' })
    expect(created().reviewStatus).toBe('FAIL')
  })

  it('a weak editorial checklist → NEEDS_REVISION', async () => {
    scriptModel({ scores: { ...goodScores, accuracy: 2, unsupportedClaims: ['a', 'b', 'c'] } })
    await expect(run()).resolves.toMatchObject({ status: 'DRAFT' })
    expect(created().reviewStatus).toBe('NEEDS_REVISION')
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
