import {
  affiliateDisclosure,
  detectMarket,
  expandBuyLinks,
  keepKnownInternalLinks,
  normalizeCitations,
  retagMarkdown,
  verifyLinks,
  type AffiliateTags,
} from '../../src/modules/ai/links'

const noTags: AffiliateTags = { amazonUs: '', amazonUk: '', amazonIn: '', flipkart: '' }
const tags: AffiliateTags = { amazonUs: 'us-20', amazonUk: 'uk-21', amazonIn: 'in-21', flipkart: 'fk1' }

describe('detectMarket', () => {
  it('picks India only when the topic says so', () => {
    expect(detectMarket('Best laptops under ₹40,000')).toBe('IN')
    expect(detectMarket('Best phones', 'Top picks in India this year')).toBe('IN')
    expect(detectMarket('Best budget phones in 2026', undefined)).toBe('IN_FIRST')
    expect(detectMarket('Best laptops in the UK', undefined)).toBe('US_UK')
    expect(detectMarket('Best phones under $500')).toBe('US_UK')
    expect(detectMarket('What AI gadgets can do for us')).toBe('IN_FIRST')
  })
})

describe('expandBuyLinks', () => {
  it('links the first mention to Amazon US/UK search and leaves later mentions plain', () => {
    const md = 'Get the [[buy:Pixel 10 Pro]] now. The [[buy:pixel 10 pro]] wins.'
    const out = expandBuyLinks(md, 'US_UK', noTags)
    expect(out).toBe(
      'Get the Pixel 10 Pro ([Amazon US](https://www.amazon.com/s?k=Pixel%2010%20Pro) · [Amazon UK](https://www.amazon.co.uk/s?k=Pixel%2010%20Pro)) now. The pixel 10 pro wins.',
    )
  })

  it('uses Amazon.in and Flipkart for India, with affiliate IDs when set', () => {
    const out = expandBuyLinks('Try [[buy:Redmi Note 15]].', 'IN', tags)
    expect(out).toContain('https://www.amazon.in/s?k=Redmi%20Note%2015&tag=in-21')
    expect(out).toContain('https://www.flipkart.com/search?q=Redmi%20Note%2015&affid=fk1')
  })

  it('keeps headings plain and adds a Check price line under them', () => {
    const out = expandBuyLinks('### [[buy:iPhone 18]]\nGreat camera.', 'US_UK', tags)
    expect(out.split('\n')[0]).toBe('### iPhone 18')
    expect(out).toContain('**Check price:** [Amazon US](https://www.amazon.com/s?k=iPhone%2018&tag=us-20)')
    expect(out).toContain('&tag=uk-21')
  })

  it('collapses malformed tokens to their text', () => {
    expect(expandBuyLinks('A [[buy:]] and [[Galaxy S26]] here', 'US_UK', noTags)).toBe(
      'A  and Galaxy S26 here',
    )
  })

  it('drops the brackets of unclosed tokens', () => {
    expect(expandBuyLinks('Uses [[buy:Gemini] and [[OnStar.\n[[buy:Pixel 10', 'US_UK', noTags)).toBe(
      'Uses Gemini and OnStar.\nPixel 10',
    )
    // A [[ inside a markdown link label stays untouched elsewhere: none left at all.
    expect(expandBuyLinks('See [[buy:Kindle] now', 'US_UK', noTags)).not.toContain('[[')
  })
})

describe('affiliateDisclosure', () => {
  it('only appears when a store link carries an affiliate ID', () => {
    expect(affiliateDisclosure(expandBuyLinks('[[buy:Kindle]]', 'US_UK', noTags))).toBe('')
    expect(affiliateDisclosure(expandBuyLinks('[[buy:Kindle]]', 'US_UK', tags))).toContain(
      'As an Amazon Associate',
    )
  })
})

describe('verifyLinks', () => {
  const fakeFetch = (status: Record<string, number | 'error'>) =>
    jest.fn(async (url: string | URL | Request) => {
      const s = status[String(url)]
      if (s === 'error' || s === undefined) throw new Error('getaddrinfo ENOTFOUND')
      return { status: s } as Response
    }) as unknown as typeof fetch

  it('unlinks 404s and dead hosts, keeps live, bot-blocked and store links', async () => {
    const md = [
      '[Live](https://ok.example/a)',
      '[Gone](https://ok.example/missing)',
      '[Blocked](https://strict.example/)',
      '[NoHost](https://nohost.example/)',
      '[Amazon US](https://www.amazon.com/s?k=x)',
    ].join(' ')
    const f = fakeFetch({
      'https://ok.example/a': 200,
      'https://ok.example/missing': 404,
      'https://strict.example/': 403,
      'https://nohost.example/': 'error',
    })
    const out = await verifyLinks(md, f)
    expect(out).toBe(
      '[Live](https://ok.example/a) Gone [Blocked](https://strict.example/) NoHost [Amazon US](https://www.amazon.com/s?k=x)',
    )
    expect((f as jest.Mock).mock.calls.some(([u]) => String(u).includes('amazon'))).toBe(false)
  })
})

describe('keepKnownInternalLinks', () => {
  it('keeps links to real posts once and unlinks unknown slugs', () => {
    const md =
      'See [laptops](/blog/best-laptops) and [again](/blog/best-laptops/) and [fake](/blog/made-up-post). [Ext](https://example.com/blog/x)'
    expect(keepKnownInternalLinks(md, ['best-laptops'])).toBe(
      'See [laptops](/blog/best-laptops) and again and fake. [Ext](https://example.com/blog/x)',
    )
  })
})

describe('OneLink (US tag only)', () => {
  it('shows one amazon.com link that Amazon routes to UK and other local stores', () => {
    const out = expandBuyLinks('Get [[buy:Kindle]].', 'US_UK', { ...noTags, amazonUs: 'us-20' })
    expect(out).toBe('Get Kindle ([Check price on Amazon](https://www.amazon.com/s?k=Kindle&tag=us-20)).')
  })
})

describe('retagMarkdown', () => {
  const old =
    'Try Kindle ([Amazon US](https://www.amazon.com/s?k=Kindle) · [Amazon UK](https://www.amazon.co.uk/s?k=Kindle)).'

  it('adds the matching affiliate ID to untagged store links and appends the disclosure', () => {
    const out = retagMarkdown(old, tags)
    expect(out).toContain('https://www.amazon.com/s?k=Kindle&tag=us-20')
    expect(out).toContain('https://www.amazon.co.uk/s?k=Kindle&tag=uk-21')
    expect(out).toContain('As an Amazon Associate')
  })

  it('leaves links alone when no ID is set for that store, and never double-tags', () => {
    const usOnly = retagMarkdown(old, { ...noTags, amazonUs: 'us-20' })
    expect(usOnly).toContain('https://www.amazon.co.uk/s?k=Kindle)')
    expect(retagMarkdown(usOnly, { ...noTags, amazonUs: 'us-20' })).toBe(usOnly)
    expect(retagMarkdown(old, noTags)).toBe(old)
  })

  it('tags Flipkart and Amazon.in links for India posts', () => {
    const out = retagMarkdown(
      '[Amazon.in](https://www.amazon.in/s?k=Redmi) · [Flipkart](https://www.flipkart.com/search?q=Redmi)',
      tags,
    )
    expect(out).toContain('https://www.amazon.in/s?k=Redmi&tag=in-21')
    expect(out).toContain('https://www.flipkart.com/search?q=Redmi&affid=fk1')
  })
})

describe('India-first product links', () => {
  it('links Amazon.in and Flipkart first, then Amazon US', () => {
    expect(expandBuyLinks('Try [[buy:Galaxy S26]].', 'IN_FIRST', noTags)).toBe(
      'Try Galaxy S26 ([Amazon.in](https://www.amazon.in/s?k=Galaxy%20S26) · [Flipkart](https://www.flipkart.com/search?q=Galaxy%20S26) · [Amazon US](https://www.amazon.com/s?k=Galaxy%20S26)).',
    )
  })
})

describe('normalizeCitations', () => {
  it('rewrites square-bracketed citations to parenthesised links', () => {
    const url = 'https://www.cisa.gov/news-events/alerts/x'
    expect(normalizeCitations(`exploited [[cisa.gov](${url})]. Agencies [[cisa.gov](${url})).`)).toBe(
      `exploited ([cisa.gov](${url})). Agencies ([cisa.gov](${url})).`,
    )
    // Already-correct citations and plain links are left alone.
    expect(normalizeCitations(`ok ([cisa.gov](${url})) and [CISA](${url})`)).toBe(`ok ([cisa.gov](${url})) and [CISA](${url})`)
  })
})
