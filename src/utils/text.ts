import slugifyLib from 'slugify'

/** URL-safe slug: lowercased, stripped of punctuation. */
export function toSlug(input: string): string {
  // Drop currency symbols first — slugify spells them out ("₹" → "indian-rupee").
  return slugifyLib(input.replace(/\p{Sc}/gu, ''), { lower: true, strict: true, trim: true })
}

/** ~200 wpm reading estimate in minutes, floored at 1. */
export function readingTimeMinutes(content: string): number {
  const words = content.trim().split(/\s+/).filter(Boolean).length
  return Math.max(1, Math.ceil(words / 200))
}

/**
 * Derive a plain-text excerpt from (possibly HTML/markdown) content, trimmed to
 * a word boundary near `maxLen`.
 */
export function deriveExcerpt(content: string, maxLen = 160): string {
  const plain = content
    .replace(/<[^>]+>/g, ' ') // strip HTML tags
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // links → their text (drop the URL)
    .replace(/\(?\bhttps?:\/\/\S+\)?/g, '') // bare URLs
    .replace(/[#*_`>[\]()]/g, '') // strip common markdown
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= maxLen) return plain
  const cut = plain.slice(0, maxLen)
  const lastSpace = cut.lastIndexOf(' ')
  return `${cut.slice(0, lastSpace > 0 ? lastSpace : maxLen).trim()}…`
}

const STOPWORDS = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'for', 'on', 'with', 'is', 'your', 'you', 'how', 'why', 'what'])

function wordSet(title: string): Set<string> {
  return new Set(toSlug(title).split('-').filter((w) => w && !STOPWORDS.has(w)))
}

/** Jaccard similarity of significant words — catches light paraphrases. */
export function isNearDuplicate(a: string, b: string, threshold = 0.75): boolean {
  if (toSlug(a) === toSlug(b)) return true
  const wa = wordSet(a)
  const wb = wordSet(b)
  if (wa.size === 0 || wb.size === 0) return false
  let inter = 0
  for (const w of wa) if (wb.has(w)) inter++
  return inter / (wa.size + wb.size - inter) >= threshold
}
