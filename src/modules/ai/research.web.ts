import { env } from '../../config/env'
import { OUTDATED_MONTHS } from './claims'
import { logger } from '../../config/logger'
import { BRIEF_SCHEMA, EXTRACT_SCHEMA } from './judge'
import { extractJson, salvageArrayObjects } from '../../utils/json'
import { generate } from './providers'
import { chatWithTools, type LocalTool, type ToolCall } from './providers/local.provider'
import { dateContext } from './prompts/system'
import { overlap } from './quality'
import { normaliseFactSheet, sameCompany, type ResearchFact, type ResearchResult, type ResearchSource } from './research'
import { briefPrompt, extractPrompt } from './research.local'
import { PRIMARY_KINDS, SKIP_HOSTS, classifySource, host, readPage, type SourceKind, type WebPage } from './webpage'
import { resolveNewsHit, searchWeb, type SearchHit, type SearchScope } from './websearch'

/**
 * ₹0 web research on the local model (TECHSAHI_QUALITY_STANDARDS.md §2). A controlled agent
 * loop: the helper model plans — which searches to run and which pages to open, by number
 * from a list the code built — and the code enforces the rules:
 *   - only pages that were actually opened can be cited; a search snippet is never a source;
 *   - a fact is kept only if its quote really appears in the page text we downloaded;
 *   - searches and page reads are capped; if the model stops early or can't call tools,
 *     the code keeps reading the best remaining sources (primary sources first);
 *   - facts on prices, specs, benchmarks and statistics from pages older than 18 months are
 *     dropped as possibly outdated; facts that disagree across sources go to "disagreements".
 * Each planning round gets a fresh, short state message (not the whole history), which keeps
 * prompts small on a 2-core CPU.
 */

const MAX_ROUNDS = 3
const MAX_SEARCHES = 8
const MAX_READS = 8
const READS_PER_ROUND = 4
/** Stop once this many pages have given verified facts (with a primary source among them). */
const TARGET_SOURCES = 6
const MAX_CHARS_PER_SOURCE = 5000
const MAX_CANDIDATES_SHOWN = 18
const MAX_PER_HOST = 2
const TIME_SENSITIVE: Array<ResearchFact['kind']> = ['price', 'spec', 'benchmark', 'statistic']

const KIND_RANK: Record<SourceKind, number> = {
  official: 0,
  government: 0,
  standards: 0,
  research: 1,
  news: 2,
  other: 3,
  reference: 4,
}

interface Candidate {
  url: string
  title: string
  snippet?: string
  kind: SourceKind
  from: 'seed' | 'search' | 'link'
  publisher?: string
  publishedAt?: string
}

const canonical = (url: string) => url.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()

const TOOLS: LocalTool[] = [
  {
    name: 'web_search',
    description: 'Search the web. Results are added to the candidate list; they are leads, not sources.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Specific query, e.g. product + version + "release notes", or site:example.com …' },
        scope: { type: 'string', enum: ['web', 'news', 'papers'], description: 'web (default), news coverage, or research papers' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_page',
    description: 'Open one candidate page by its number and extract verified facts from it.',
    parameters: { type: 'object', properties: { candidate: { type: 'number', description: 'Number from the candidate list' } }, required: ['candidate'] },
  },
  {
    name: 'finish',
    description: 'Stop researching: enough good sources, or nothing useful left.',
    parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
  },
]

const PLANNER_SYSTEM = `You plan the research for an article on TechSahi, a technology publication. You don't write. You choose searches and pages so the article rests on evidence.
Rules:
- Open original sources first: the company's or project's own announcement, documentation, release notes or GitHub; government or regulator pages; standards (RFC, W3C); research papers. Then 2–3 reputable independent publications.
- A search result is only a lead. Facts come only from pages opened with read_page.
- Prefer the newest pages. For prices, versions and specs, open the official page.
- Follow references: if an opened page links to the original announcement, paper or documentation, open that.
- Skip opinion pieces, listicles, SEO content farms, forums, social media and pages about a different product.
- Search with specific queries (name + version + "release notes" / "documentation" / "announcement", site:domain, "paper").
- Call finish when at least 5 good sources including a primary one have been opened, or nothing useful is left.
Reply only with tool calls; several in one reply is fine.`

export const STOPWORDS = new Set('about after also and another are been being but can could first for from get gets had has have how into its just more most new next not now one our out over said says than that the their them then there these they this those through two using was were what when where which while who why will with your'.split(' '))

/** A feed title without labels like "[Infographic]" or "[Editorial]" (they pollute searches). */
export const cleanTopic = (topic: string) => topic.replace(/^\s*(\[[^\]]{1,40}\]\s*)+/, '').trim()

/** Distinctive words of a topic (no stopwords, no labels). */
export function topicTerms(topic: string): string[] {
  return [...new Set((cleanTopic(topic).toLowerCase().match(/[a-z0-9][a-z0-9.+-]{2,}/g) ?? []).filter((w) => !STOPWORDS.has(w)))]
}

const termHits = (text: string, terms: string[]) => {
  const t = text.toLowerCase()
  return terms.filter((w) => t.includes(w)).length
}

/** A page is about the topic when it mentions at least 40% of its words (and at least two). */
export function isRelevant(text: string, terms: string[]): boolean {
  return termHits(text, terms) >= Math.min(terms.length, Math.max(2, Math.ceil(terms.length * 0.4)))
}

/** Same text as a page already read (one press release on several regional sites). */
const DUPLICATE_SHARE = 0.6

/** Best unread candidates: primary sources first, then seeds, then newest; at most 2 per site. */
export function rankCandidates(cands: Candidate[], readHosts: string[]): Candidate[] {
  const perHost = new Map<string, number>()
  for (const h of readHosts) perHost.set(h, (perHost.get(h) ?? 0) + 1)
  return [...cands]
    .sort(
      (a, b) =>
        KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
        (a.from === 'seed' ? 0 : 1) - (b.from === 'seed' ? 0 : 1) ||
        (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''),
    )
    .filter((c) => {
      const h = host(c.url)
      const n = perHost.get(h) ?? 0
      if (n >= MAX_PER_HOST) return false
      perHost.set(h, n + 1)
      return true
    })
}

/** Facts on time-sensitive things (prices, specs…) from pages older than OUTDATED_MONTHS. */
export function isOutdated(fact: ResearchFact, source: ResearchSource | undefined, now = new Date()): boolean {
  if (!TIME_SENSITIVE.includes(fact.kind)) return false
  const dated = source?.modifiedAt ?? source?.publishedAt
  if (!dated) return false
  const months = (now.getTime() - new Date(dated).getTime()) / (30.44 * 864e5)
  return months > OUTDATED_MONTHS
}

const numbersIn = (s: string) => new Set((s.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, '')))

/**
 * Keep a model-reported conflict only when it's real on its face: the two facts come from
 * different publishers and state different numbers or dates.
 */
export function plausibleConflict(a: ResearchFact, b: ResearchFact): boolean {
  if (sameCompany(host(a.source), host(b.source))) return false
  const na = numbersIn(a.claim)
  const nb = numbersIn(b.claim)
  if (!na.size || !nb.size) return false
  return [...na].some((n) => !nb.has(n)) || [...nb].some((n) => !na.has(n))
}

function conflictPrompt(topic: string, facts: ResearchFact[]): string {
  return `${dateContext()}
Topic: "${topic}"
Facts from different sources:
${facts.map((f, i) => `${i + 1}. ${f.claim} (${host(f.source)})`).join('\n')}

Find pairs of facts from DIFFERENT sources that give conflicting values (numbers, dates, prices, versions, limits) for the same thing. Ignore facts that are merely different. Reply with ONLY JSON:
{"conflicts":[{"a":1,"b":2,"about":"what they disagree on"}]}
Reply {"conflicts":[]} if there are none.`
}

function stateMessage(args: {
  topic: string
  angle?: string
  read: Array<{ page: WebPage; kind: SourceKind; facts: number }>
  shown: Candidate[]
  searchesLeft: number
  readsLeft: number
}): string {
  const line = (kind: SourceKind, h: string, date: string | undefined, title: string) =>
    `[${kind}] ${h}${date ? ` — ${date.slice(0, 10)}` : ''} — "${title.slice(0, 110)}"`
  return `${dateContext()}
Topic: "${args.topic}"${args.angle ? `\nAngle: ${args.angle}` : ''}

Pages opened so far (${args.read.length}):
${args.read.map((r) => `- ${line(r.kind, host(r.page.finalUrl), r.page.publishedAt, r.page.title)} — ${r.facts} verified fact(s)`).join('\n') || '- none yet'}

Unopened candidates (open with read_page and the number):
${args.shown.map((c, i) => `${i + 1}. ${line(c.kind, host(c.url), c.publishedAt, c.title)}`).join('\n') || '- none — search for more'}

Searches left: ${args.searchesLeft}. Pages left to open: ${args.readsLeft}.`
}

/**
 * Research a topic from the web with the local model. Never throws; `sheet: null` with a
 * reason when there isn't enough verified material.
 */
export async function researchTopicWeb(args: {
  topic: string
  angle?: string
  /** Pages to start from (feed items, campaign sources, related links). */
  seedSources?: ResearchSource[]
  /** Hosts of the company/project the topic is about (marks its pages "official"). */
  officialHosts?: string[]
  now?: Date
}): Promise<ResearchResult> {
  const now = args.now ?? new Date()
  const model = env.LOCAL_AI_HELPER_MODEL || env.LOCAL_AI_MODEL
  const topic = cleanTopic(args.topic)
  const terms = topicTerms(`${topic} ${args.angle ?? ''}`)
  const officialHosts = [
    ...new Set([...(args.officialHosts ?? []), ...(args.seedSources ?? []).filter((s) => s.kind === 'official').map((s) => host(s.url))]),
  ]
  const classify = (url: string) => classifySource(url, { topic, officialHosts })
  const log: string[] = []
  const candidates = new Map<string, Candidate>()
  const tried = new Set<string>()
  const read: Array<{ page: WebPage; kind: SourceKind; facts: number; candidate: Candidate }> = []
  const pageTexts = new Map<string, string>()
  const rawFacts: unknown[] = []
  let searches = 0
  let fetches = 0

  const addCandidate = (c: Omit<Candidate, 'kind'> & { kind?: SourceKind }) => {
    const key = canonical(c.url)
    if (!/^https?:\/\//.test(c.url) || SKIP_HOSTS.test(host(c.url)) || candidates.has(key) || tried.has(key)) return
    // Search results and links must at least mention the topic (junk results never reach the list).
    if (c.from !== 'seed' && termHits(`${c.title} ${c.snippet ?? ''} ${c.url}`, terms) === 0) return
    candidates.set(key, { ...c, kind: c.kind ?? classify(c.url) })
  }
  const addHits = async (hits: SearchHit[]) => {
    let resolved = 0
    for (const hit of hits) {
      if (hit.engine === 'google-news') {
        // Resolve a few wrapped news links per search (each costs one Bing query).
        const known = [...candidates.values()].some((c) => c.publisher && c.publisher === hit.publisher)
        if (known || resolved >= 3) continue
        resolved += 1
        const real = await resolveNewsHit(hit)
        if (real) addCandidate({ url: real.url, title: hit.title, from: 'search', ...(hit.publisher ? { publisher: hit.publisher } : {}), ...(hit.publishedAt ? { publishedAt: hit.publishedAt } : {}) })
        continue
      }
      addCandidate({ url: hit.url, title: hit.title, snippet: hit.snippet, from: 'search', ...(hit.publisher ? { publisher: hit.publisher } : {}), ...(hit.publishedAt ? { publishedAt: hit.publishedAt } : {}) })
    }
  }
  const search = async (query: string, scope: SearchScope) => {
    if (searches >= MAX_SEARCHES || !query.trim()) return
    searches += 1
    const hits = await searchWeb(query.slice(0, 200), scope)
    log.push(`search (${scope}): "${query.slice(0, 120)}" → ${hits.length} result(s)`)
    await addHits(hits)
  }

  const readCandidate = async (c: Candidate) => {
    const key = canonical(c.url)
    candidates.delete(key)
    tried.add(key)
    // Blocked and off-topic pages don't count as reads, so cap attempts too.
    if (read.length >= MAX_READS || fetches >= MAX_READS * 2) return
    fetches += 1
    const page = await readPage(c.url)
    if (page.status !== 'ok') {
      log.push(`skip ${c.url}: ${page.status}`)
      return
    }
    tried.add(canonical(page.finalUrl))
    if (!isRelevant(`${page.title} ${page.text}`, terms)) {
      log.push(`skip ${page.finalUrl}: not about the topic`)
      return
    }
    const twin = read.find((r) => overlap(page.text, r.page.text).share > DUPLICATE_SHARE)
    if (twin) {
      log.push(`skip ${page.finalUrl}: same text as ${twin.page.finalUrl}`)
      return
    }
    const kind = classify(page.finalUrl)
    pageTexts.set(page.finalUrl, page.fullText)
    let facts = 0
    try {
      const res = await generate({
        provider: 'local',
        model,
        messages: [{ role: 'user', content: extractPrompt(topic, page.finalUrl, page.text.slice(0, MAX_CHARS_PER_SOURCE)) }],
        maxTokens: 800,
        jsonSchema: EXTRACT_SCHEMA,
        temperature: 0.1,
      })
      // A long page can hit the output limit mid-list: keep every complete fact.
      let list: Array<Record<string, unknown>>
      try {
        list = extractJson<{ facts?: Array<Record<string, unknown>> }>(res.text).facts ?? []
      } catch {
        list = salvageArrayObjects(res.text, 'facts')
      }
      for (const f of list) rawFacts.push({ ...f, source: page.finalUrl })
      facts = list.length
    } catch (err) {
      logger.warn('web research: fact extraction failed', { url: page.finalUrl, error: String(err) })
    }
    read.push({ page, kind, facts, candidate: c })
    log.push(`read [${kind}] ${page.finalUrl}${page.publishedAt ? ` (${page.publishedAt.slice(0, 10)})` : ''}: ${facts} fact(s) extracted`)
    // References inside the article: original announcements, papers, docs.
    for (const l of page.links.slice(0, 25)) addCandidate({ url: l.url, title: l.text || l.url, from: 'link' })
  }

  const enough = () => {
    const withFacts = read.filter((r) => r.facts > 0)
    const publishers: string[] = []
    for (const r of withFacts) {
      const h = host(r.page.finalUrl)
      if (!publishers.some((p) => sameCompany(p, h))) publishers.push(h)
    }
    return (
      read.length >= MAX_READS ||
      (withFacts.length >= TARGET_SOURCES && publishers.length >= 2 && withFacts.some((r) => PRIMARY_KINDS.includes(r.kind)))
    )
  }

  // ── Start: the given pages, plus coverage and web results for the topic (no model needed) ──
  for (const s of args.seedSources ?? []) addCandidate({ url: s.url, title: s.title, from: 'seed', ...(s.kind ? { kind: s.kind } : {}) })
  await search(topic, 'news')
  await search(topic, 'web')

  // ── Planning rounds ──
  for (let round = 1; round <= MAX_ROUNDS && !enough(); round += 1) {
    // No primary source read or in sight: look for the original announcement/docs ourselves
    // (the planner doesn't always think to).
    const primarySeen = [...candidates.values()].some((c) => PRIMARY_KINDS.includes(c.kind)) || read.some((r) => PRIMARY_KINDS.includes(r.kind))
    if (round === 2 && !primarySeen) await search(`${topic} official announcement`, 'web')
    const ranked = rankCandidates([...candidates.values()], read.map((r) => host(r.page.finalUrl)))
    const shown = ranked.slice(0, MAX_CANDIDATES_SHOWN)
    let calls: ToolCall[] = []
    try {
      const res = await chatWithTools({
        model,
        system: PLANNER_SYSTEM,
        user: stateMessage({
          topic,
          ...(args.angle ? { angle: args.angle } : {}),
          read,
          shown,
          searchesLeft: MAX_SEARCHES - searches,
          readsLeft: MAX_READS - read.length,
        }),
        tools: TOOLS,
      })
      calls = res.toolCalls
    } catch (err) {
      log.push(`planner unavailable: ${String(err).slice(0, 120)}`)
    }
    const picks: Candidate[] = []
    let finished = false
    for (const call of calls) {
      if (call.name === 'web_search') {
        const scope = ['web', 'news', 'papers'].includes(String(call.arguments.scope)) ? (call.arguments.scope as SearchScope) : 'web'
        await search(String(call.arguments.query ?? ''), scope)
      } else if (call.name === 'read_page') {
        const n = Number(call.arguments.candidate)
        const c = shown[n - 1]
        if (c && !picks.includes(c) && picks.length < READS_PER_ROUND) picks.push(c)
        else if (!c) log.push(`planner asked for candidate ${String(call.arguments.candidate)} (not on the list) — ignored`)
      } else if (call.name === 'finish') {
        finished = true
        log.push(`planner finished: ${String(call.arguments.reason ?? '').slice(0, 160)}`)
      }
    }
    log.push(`round ${round}: ${calls.length} tool call(s), ${picks.length} page(s) chosen`)
    // The code guarantees progress: if the model picked nothing (or quit early), read the best
    // remaining candidates itself, primary sources first.
    if (!picks.length && !enough()) {
      const fresh = rankCandidates([...candidates.values()], read.map((r) => host(r.page.finalUrl)))
      picks.push(...fresh.slice(0, READS_PER_ROUND))
      if (picks.length) log.push(`round ${round}: reading top-ranked candidates (${picks.length})`)
    }
    if (!picks.length) break
    for (const c of picks) await readCandidate(c)
    if (finished && read.filter((r) => r.facts > 0).length >= 5) break
  }

  const empty = { pageTexts, cost: 0, searches, fetches, model, log }
  const sources: ResearchSource[] = read.map((r) => ({
    title: r.page.title || r.candidate.title,
    url: r.page.finalUrl,
    publisher: r.page.siteName ?? r.candidate.publisher ?? host(r.page.finalUrl),
    kind: r.kind,
    ...(r.page.publishedAt ?? r.candidate.publishedAt ? { publishedAt: (r.page.publishedAt ?? r.candidate.publishedAt)! } : {}),
    ...(r.page.modifiedAt ? { modifiedAt: r.page.modifiedAt } : {}),
    ...(r.page.author ? { author: r.page.author } : {}),
  }))
  const draft = normaliseFactSheet({ facts: rawFacts, articleType: 'explainer' }, sources, pageTexts)
  // Verified, about the topic (a fact sharing no word with it came from an off-topic part of a
  // page), and each stated once.
  const seenClaims = new Set<string>()
  const verified = (draft?.facts ?? []).filter((f) => {
    const key = f.claim.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    if (!f.evidenceVerified || termHits(f.claim, terms) === 0 || seenClaims.has(key)) return false
    seenClaims.add(key)
    return true
  })
  if (verified.length < 3) {
    return { sheet: null, unavailableReason: `only ${verified.length} quote-verified fact(s) from ${read.length} page(s) read`, ...empty }
  }

  // ── Outdated and conflicting facts ──
  const bySource = new Map(sources.map((s) => [s.url, s]))
  const rejectedFacts: NonNullable<ResearchResult['rejectedFacts']> = []
  let kept = verified.filter((f) => {
    if (!isOutdated(f, bySource.get(f.source), now)) return true
    const s = bySource.get(f.source)
    rejectedFacts.push({ ...f, status: 'OUTDATED', note: `source dated ${(s?.modifiedAt ?? s?.publishedAt ?? '').slice(0, 10)}; may be out of date` })
    return false
  })
  const disagreements: string[] = []
  if (new Set(kept.map((f) => host(f.source))).size >= 2) {
    try {
      const list = kept.slice(0, 30)
      const res = await generate({ provider: 'local', model, messages: [{ role: 'user', content: conflictPrompt(topic, list) }], maxTokens: 500, temperature: 0.1 })
      const json = extractJson<{ conflicts?: Array<{ a?: unknown; b?: unknown; about?: unknown }> }>(res.text)
      const drop = new Set<ResearchFact>()
      for (const c of json.conflicts ?? []) {
        const a = list[Number(c.a) - 1]
        const b = list[Number(c.b) - 1]
        if (!a || !b || a === b || !plausibleConflict(a, b)) continue
        disagreements.push(`${String(c.about ?? 'Sources disagree').slice(0, 120)}: ${host(a.source)} says "${a.claim}" (${a.source}); ${host(b.source)} says "${b.claim}" (${b.source})`)
        for (const f of [a, b]) {
          if (drop.has(f)) continue
          drop.add(f)
          rejectedFacts.push({ ...f, status: 'CONTRADICTED', note: String(c.about ?? 'conflicts with another source').slice(0, 200) })
        }
      }
      kept = kept.filter((f) => !drop.has(f))
    } catch (err) {
      log.push(`conflict check unavailable: ${String(err).slice(0, 120)}`)
    }
  }

  // ── Brief ──
  let planned: Record<string, unknown> = {}
  try {
    const res = await generate({
      provider: 'local',
      model,
      messages: [{ role: 'user', content: briefPrompt(topic + (args.angle ? ` — ${args.angle}` : ''), kept.map((f) => `- ${f.claim}`).join('\n')) }],
      maxTokens: 700,
      jsonSchema: BRIEF_SCHEMA,
      temperature: 0.2,
    })
    planned = extractJson<Record<string, unknown>>(res.text)
  } catch (err) {
    logger.warn('web research brief failed', { topic: args.topic, error: String(err) })
  }
  const sheet = normaliseFactSheet(
    { ...planned, disagreements: [...disagreements, ...(Array.isArray(planned.disagreements) ? planned.disagreements : [])], facts: kept },
    sources,
    pageTexts,
  )
  logger.info('web research done', { topic: args.topic, model, searches, fetches, read: read.length, verifiedFacts: kept.length, rejected: rejectedFacts.length })
  return sheet
    ? { sheet, pageTexts, cost: 0, searches, fetches, model, log, rejectedFacts }
    : { sheet: null, unavailableReason: 'research brief unusable', ...empty, rejectedFacts }
}
