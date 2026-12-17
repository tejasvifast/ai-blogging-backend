process.env.DEFAULT_AI_PROVIDER = 'local'
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key-that-must-never-be-used'

import { generate } from '../../src/modules/ai/providers'
import { anthropicProvider } from '../../src/modules/ai/providers/anthropic.provider'
import { parseFeed, rankTopics, type Feed } from '../../src/modules/ai/research.local'

const official: Feed = { name: 'Google', url: 'https://blog.google/rss/', category: 'technology', official: true }
const press: Feed = { name: 'Ars', url: 'https://ars.example/rss', category: 'technology', official: false }

describe('local provider', () => {
  const realFetch = global.fetch
  afterEach(() => {
    global.fetch = realFetch
    jest.restoreAllMocks()
  })

  it('calls Ollama on localhost with thinking off and strips <think> blocks', async () => {
    const fetchMock = jest.fn(async () =>
      new Response(
        JSON.stringify({ model: 'qwen3.5:9b', message: { content: '<think>x</think>Hello' }, prompt_eval_count: 10, eval_count: 5, eval_duration: 2e9 }),
        { status: 200 },
      ),
    )
    global.fetch = fetchMock as unknown as typeof fetch
    const res = await generate({ messages: [{ role: 'user', content: 'hi' }] })
    expect(res).toMatchObject({ text: 'Hello', provider: 'local', usage: { totalTokens: 15 } })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://127.0.0.1:11434/api/chat')
    expect(JSON.parse(String(init.body))).toMatchObject({ think: false, stream: false })
  })

  it('never falls back to a paid API when the local model fails', async () => {
    global.fetch = (async () => new Response('{"error":"model not found"}', { status: 404 })) as unknown as typeof fetch
    const paid = jest.spyOn(anthropicProvider, 'generate')
    await expect(generate({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/All AI providers failed/)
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
