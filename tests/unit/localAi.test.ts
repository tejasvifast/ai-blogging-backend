process.env.DEFAULT_AI_PROVIDER = 'local'
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key-that-must-never-be-used'

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { env } from '../../src/config/env'
import { generate } from '../../src/modules/ai/providers'
import { anthropicProvider } from '../../src/modules/ai/providers/anthropic.provider'
import { categoryFor, parseFeed, rankTopics, type Feed } from '../../src/modules/ai/research.local'

const official: Feed = { name: 'Google', url: 'https://blog.google/rss/', category: 'technology', official: true }
const press: Feed = { name: 'Ars', url: 'https://ars.example/rss', category: 'technology', official: false }

describe('local provider', () => {
  let server: Server
  let reply: { status: number; body: string } = { status: 200, body: '{}' }
  let lastBody = ''
  beforeAll(async () => {
    server = createServer((req, res) => {
      let b = ''
      req.on('data', (c) => (b += c))
      req.on('end', () => {
        lastBody = b
        res.writeHead(reply.status, { 'content-type': 'application/json' })
        res.end(reply.body)
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    ;(env as { LOCAL_AI_URL: string }).LOCAL_AI_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => server.close())

  it('calls the local Ollama chat API with thinking off and strips <think> blocks', async () => {
    reply = {
      status: 200,
      body: JSON.stringify({ model: 'qwen3.5:9b', message: { content: '<think>x</think>Hello' }, prompt_eval_count: 10, eval_count: 5, eval_duration: 2e9 }),
    }
    const res = await generate({ messages: [{ role: 'user', content: 'hi' }] })
    expect(res).toMatchObject({ text: 'Hello', provider: 'local', usage: { totalTokens: 15 } })
    expect(JSON.parse(lastBody)).toMatchObject({ think: false, stream: false })
  })

  it('judging calls send a JSON schema (valid replies) and a fixed seed at temperature 0 (same verdict every time)', async () => {
    reply = { status: 200, body: JSON.stringify({ message: { content: '{"verdict":"supports","why":"same"}' } }) }
    const schema = { type: 'object', properties: { verdict: { type: 'string' } } }
    await generate({ messages: [{ role: 'user', content: 'judge' }], jsonSchema: schema, temperature: 0, seed: 7 })
    expect(JSON.parse(lastBody)).toMatchObject({ format: schema, options: { temperature: 0, seed: 7 } })
    // Writing calls stay free-form.
    await generate({ messages: [{ role: 'user', content: 'write' }] })
    expect(JSON.parse(lastBody)).not.toHaveProperty('format')
  })

  it('never falls back to a paid API when the local model fails, and keeps the real cause', async () => {
    reply = { status: 404, body: '{"error":"model not found"}' }
    const paid = jest.spyOn(anthropicProvider, 'generate')
    await expect(generate({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/All AI providers failed: .*model not found/)
    expect(paid).not.toHaveBeenCalled()
  })
})

describe('feed research', () => {
  const rss = `<rss><channel>
    <item><title><![CDATA[Gemini 4 launches for developers]]></title><link>https://blog.google/gemini-4</link><pubDate>Tue, 15 Dec 2026 10:00:00 GMT</pubDate><description>Today we launch</description></item>
  </channel></rss>`
  const atom = `<feed><entry><title>Google launches Gemini 4 for developers</title><link href="https://ars.example/gemini-4"/><updated>2026-12-15T12:00:00Z</updated><summary>Analysis</summary></entry>
  <entry><title>Unrelated story about laptops</title><link href="https://ars.example/laptops"/><updated>2026-12-15T12:00:00Z</updated></entry></feed>`

  it('parses RSS and Atom', () => {
    expect(parseFeed(rss, official)[0]).toMatchObject({ title: 'Gemini 4 launches for developers', url: 'https://blog.google/gemini-4' })
    expect(parseFeed(atom, press).map((i) => i.url)).toEqual(['https://ars.example/gemini-4', 'https://ars.example/laptops'])
  })

  it('ranks stories covered by independent sites (with an official source) first and skips ones we already have', () => {
    const items = [...parseFeed(rss, official), ...parseFeed(atom, press)]
    const now = new Date('2026-12-16T00:00:00Z')
    const ranked = rankTopics(items, [], now)
    expect(ranked[0]).toMatchObject({ domains: 2, official: true })
    expect(ranked[0]!.title).toMatch(/Gemini 4/)
    expect(rankTopics(items, ['Gemini 4 launches for developers'], now).every((c) => !/Gemini/.test(c.title))).toBe(true)
  })

  it('skips customer stories, case studies, listicles and entertainment (by URL, category or title)', () => {
    const openai: Feed = { name: 'OpenAI', url: 'https://openai.com/news/rss.xml', category: 'technology', official: true }
    const item = (title: string, link: string, category = '') =>
      `<item><title>${title}</title><link>${link}</link><pubDate>Mon, 21 Dec 2026 06:00:00 GMT</pubDate>${category ? `<category><![CDATA[${category}]]></category>` : ''}</item>`
    const xml = `<rss><channel>
      ${item('Hebbia gets the right answer in 40% fewer steps with GPT-6.3', 'https://openai.com/business/customer-stories/hebbia-gpt-6-3-astra', 'Startup')}
      ${item('How Acme ships faster with Codex', 'https://openai.com/index/acme', 'Customer Stories')}
      ${item('70 of our most helpful tips and prompts of 2026', 'https://openai.com/index/tips')}
      ${item('[Editorial] Trust: The Foundation of a True AI Companion', 'https://openai.com/index/trust')}
      ${item('Live-action Legend of Zelda gets first trailer', 'https://www.theverge.com/entertainment/1060930/zelda-trailer')}
      ${item('Highlights from Git 2.98', 'https://openai.com/index/git-2-98')}
    </channel></rss>`
    const items = parseFeed(xml, openai)
    expect(items[1]!.categories).toEqual(['Customer Stories'])
    const titles = rankTopics(items, [], new Date('2026-12-22T00:00:00Z')).map((c) => c.title)
    expect(titles).toEqual(['Highlights from Git 2.98'])
  })

  it('ranks a story covered by two publishers above a single official post', () => {
    const vendor: Feed = { name: 'Vendor', url: 'https://vendor.example/rss', category: 'technology', official: true }
    const at = 'Mon, 21 Dec 2026 06:00:00 GMT'
    const one = parseFeed(`<rss><item><title>Vendor launches Widget Pro cloud service</title><link>https://vendor.example/widget</link><pubDate>${at}</pubDate></item></rss>`, vendor)
    const two = [
      ...parseFeed(`<rss><item><title>Kernel 7.2 released with new scheduler</title><link>https://ars.example/kernel</link><pubDate>${at}</pubDate></item></rss>`, press),
      ...parseFeed(`<rss><item><title>Kernel 7.2 released with a new scheduler</title><link>https://verge.example/kernel</link><pubDate>${at}</pubDate></item></rss>`, { ...press, url: 'https://verge.example/rss' }),
    ]
    const ranked = rankTopics([...one, ...two], [], new Date('2026-12-22T00:00:00Z'))
    expect(ranked[0]!.title).toMatch(/Kernel 7\.2/)
  })

  it('files IoT stories under IoT, whichever feed they come from', () => {
    const verge: Feed = { name: 'The Verge', url: 'https://www.theverge.com/rss/index.xml', category: 'gadgets', official: false }
    const csa: Feed = { name: 'Connectivity Standards Alliance', url: 'https://csa-iot.org/feed/', category: 'iot', official: true }
    const item = (title: string, feed: Feed, categories: string[] = []) => ({ title, categories, feed })
    expect(categoryFor(item('Matter 1.5 adds cameras to the smart-home standard', verge))).toBe('iot')
    expect(categoryFor(item('Ikea’s new hub supports Matter over Thread', verge))).toBe('iot')
    expect(categoryFor(item('A cheaper doorbell camera', verge, ['Smart Home']))).toBe('iot')
    expect(categoryFor(item('Raspberry Pi 6 announced', press))).toBe('iot')
    expect(categoryFor(item('Alliance members meet in Geneva', csa))).toBe('iot')
    // Not the standard: the word "matter" in an ordinary headline.
    expect(categoryFor(item('AI chip war: why Nvidia, China and the US Matter', press))).toBe('technology')
    expect(categoryFor(item('Pixel 12 review: the camera is what matters', verge))).toBe('gadgets')
  })
})

describe('writer rules (accuracy priorities)', () => {
  it('forbids invented capabilities and case studies, and requires vendor figures to be attributed', async () => {
    const { buildSystemPrompt } = await import('../../src/modules/ai/prompts/system')
    const p = buildSystemPrompt()
    expect(p).not.toMatch(/facts you know/)
    expect(p).toMatch(/Never invent case studies, customer stories/)
    expect(p).toMatch(/own product are claims, not results/)
    expect(p).toMatch(/Primary sources first/)
  })
})

describe('relatedLinks', () => {
  const realFetch = global.fetch
  afterEach(() => {
    global.fetch = realFetch
  })
  it('returns links to other sites, skipping the same site, social and store links', async () => {
    const html = `<a href="https://blog.google/x">same</a><a href="https://developers.google.com/y">same root</a>
      <a href="https://twitter.com/google">tweet</a><a href="https://github.com/google/lyria">GitHub repo</a>
      <a href="https://www.amazon.in/s?k=x">buy</a><a href="https://arxiv.org/abs/1234">Paper on arXiv</a>`
    global.fetch = (async () => new Response(html, { status: 200 })) as unknown as typeof fetch
    const { relatedLinks } = await import('../../src/modules/ai/research.local')
    expect((await relatedLinks('https://blog.google/lyria-4')).map((l) => l.url)).toEqual([
      'https://github.com/google/lyria',
      'https://arxiv.org/abs/1234',
    ])
  })
})
