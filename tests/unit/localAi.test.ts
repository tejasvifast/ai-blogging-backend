process.env.DEFAULT_AI_PROVIDER = 'local'
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key-that-must-never-be-used'

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { env } from '../../src/config/env'
import { generate } from '../../src/modules/ai/providers'
import { anthropicProvider } from '../../src/modules/ai/providers/anthropic.provider'
import { parseFeed, rankTopics, type Feed } from '../../src/modules/ai/research.local'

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
