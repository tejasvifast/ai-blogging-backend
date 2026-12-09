// Minimal typings for the untyped `google-trends-api` package (only what we use).
declare module 'google-trends-api' {
  interface TrendsOptions {
    keyword: string | string[]
    geo?: string
    startTime?: Date
    endTime?: Date
    hl?: string
    category?: number
  }

  /** Each call resolves to a JSON string (or raw HTML when Google blocks the request). */
  const googleTrends: {
    relatedQueries(options: TrendsOptions): Promise<string>
    relatedTopics(options: TrendsOptions): Promise<string>
  }
  export default googleTrends
}
