import { config as loadDotenv } from 'dotenv'
import { z } from 'zod'

// Load .env before we read anything off process.env.
loadDotenv()

/**
 * Comma-separated string -> trimmed, de-duped string[].
 * Empty / whitespace-only entries are dropped.
 */
const csv = () =>
  z
    .string()
    .transform((val) =>
      val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string()))

const envSchema = z
  .object({
    // ── App ────────────────────────────────────────────────
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(4000),
    // Interface to bind. Unset = all interfaces; production sets 127.0.0.1 (behind Nginx).
    HOST: z.string().min(1).optional(),
    FRONTEND_URL: z.string().url(),
    API_URL: z.string().url(),

    // ── Database ───────────────────────────────────────────
    DATABASE_URL: z.string().url().startsWith('postgres'),

    // ── Redis ──────────────────────────────────────────────
    REDIS_URL: z.string().url(),

    // ── JWT ────────────────────────────────────────────────
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 chars'),
    JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET must be at least 32 chars'),
    JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
    JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
    COOKIE_DOMAIN: z.string().default('localhost'),

    // ── Google OAuth ───────────────────────────────────────
    GOOGLE_CLIENT_ID: z.string().min(1),
    GOOGLE_CLIENT_SECRET: z.string().min(1),

    // ── Admin whitelist ────────────────────────────────────
    ADMIN_EMAILS: csv().default(''),

    // ── AI providers ───────────────────────────────────────
    ANTHROPIC_API_KEY: z.string().optional().default(''),
    OPENAI_API_KEY: z.string().optional().default(''),
    DEFAULT_AI_PROVIDER: z.enum(['anthropic', 'openai', 'local']).default('anthropic'),
    // Local open-weight model via Ollama on this server (₹0 per article). Bound to localhost.
    LOCAL_AI_URL: z.string().default('http://127.0.0.1:11434'),
    LOCAL_AI_MODEL: z.string().default('qwen3.5:9b'),
    // Optional smaller model for extraction / the separate fact-check pass.
    LOCAL_AI_HELPER_MODEL: z.string().optional().default(''),
    LOCAL_AI_CTX: z.coerce.number().int().min(2048).max(65536).default(8192),
    // Who writes the article text (outline, sections, FAQ, SEO). Empty = DEFAULT_AI_PROVIDER.
    // e.g. anthropic → Claude (DEFAULT_AI_MODEL, Haiku) writes from the free local research.
    WRITER_PROVIDER: z.enum(['', 'anthropic', 'openai', 'local']).default(''),
    // Daily ₹0 article at 01:30 IST with the local model (jobs/dailyLocalArticle.job.ts).
    DAILY_LOCAL_ARTICLE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    // Articles per day (each must pass research + review; drafts unless DAILY_AUTO_PUBLISH).
    DAILY_ARTICLES: z.coerce.number().int().min(1).max(5).default(2),
    // Daily articles that pass every check (review + cross-check) go live at the next publishing
    // slot without an editor. Off: they wait as drafts (REQUIRE_EDITOR_APPROVAL).
    DAILY_AUTO_PUBLISH: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    LOCAL_AI_TIMEOUT_MS: z.coerce.number().int().min(60_000).default(30 * 60_000),
    // Worker log files (comma-separated) shown in admin → Server activity, e.g. the pm2 out/error logs.
    WORKER_LOG_FILES: z.string().optional().default(''),
    // Local research searches the web (ai/research.web.ts) instead of reading only feed pages.
    WEB_RESEARCH: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    // Self-hosted SearXNG on this server (e.g. http://127.0.0.1:8888). Empty = not used.
    SEARXNG_URL: z.string().optional().default(''),
    // Ollama web search API key (free account, rate-limited). Empty = not used.
    OLLAMA_API_KEY: z.string().optional().default(''),
    DEFAULT_AI_MODEL: z.string().default('claude-haiku-4-5-20251001'),
    // Research (web search + reading sources) and the fact-check pass. Haiku keeps the API
    // bill low; set claude-sonnet-5-5 for more thorough (pricier) research.
    RESEARCH_AI_MODEL: z.string().default('claude-haiku-4-5-20251001'),
    // Effort for models that support it (Sonnet/Opus 4.6+); ignored on Haiku 4.5.
    RESEARCH_EFFORT: z.enum(['low', 'medium', 'high']).default('low'),
    // Run the paid fact-check pass + editorial checklist on every generated article.
    // Off: generation runs only the free checks and the editor clicks "Run review".
    AUTO_REVIEW: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    // Every AI article waits for an editor's "Approve & publish", even when it passes review.
    REQUIRE_EDITOR_APPROVAL: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),

    // ── Images ─────────────────────────────────────────────
    CLOUDINARY_CLOUD_NAME: z.string().optional().default(''),
    CLOUDINARY_API_KEY: z.string().optional().default(''),
    CLOUDINARY_API_SECRET: z.string().optional().default(''),
    UNSPLASH_ACCESS_KEY: z.string().optional().default(''),

    // ── Email ──────────────────────────────────────────────
    RESEND_API_KEY: z.string().optional().default(''),
    FROM_EMAIL: z.string().email().default('noreply@example.com'),
    // Where contact-form messages go (defaults to FROM_EMAIL).
    CONTACT_EMAIL: z.string().email().optional().or(z.literal('')).default(''),

    // ── Scheduler ──────────────────────────────────────────
    // Timezone for admin cron-job schedules ("0 9 * * *" = 09:00 here).
    CRON_TIMEZONE: z.string().min(1).default('Asia/Kolkata'),

    // ── Google Analytics (GA4 Data API, read-only) ──────────
    GA4_PROPERTY_ID: z.string().optional().default(''),
    GA4_CREDENTIALS_BASE64: z.string().optional().default(''), // base64 service-account JSON
    // Search Console property (e.g. sc-domain:example.com), read with the same service account.
    GSC_SITE_URL: z.string().optional().default(''),

    // ── Store links in AI articles (optional affiliate IDs) ──
    AMAZON_TAG_US: z.string().optional().default(''),
    AMAZON_TAG_UK: z.string().optional().default(''),
    AMAZON_TAG_IN: z.string().optional().default(''),
    FLIPKART_AFFILIATE_ID: z.string().optional().default(''),

    // ── IndexNow (instant Bing/Yandex indexing; key is public by design) ──
    INDEXNOW_KEY: z.string().regex(/^[A-Za-z0-9-]{8,128}$/).optional().or(z.literal('')).default(''),

    // ── Security ───────────────────────────────────────────
    ALLOWED_ORIGINS: csv().default(''),
    BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),
    REVALIDATE_SECRET: z.string().min(16, 'REVALIDATE_SECRET must be at least 16 chars'),

    // ── Logging ────────────────────────────────────────────
    LOG_LEVEL: z.enum(['error', 'warn', 'info', 'http', 'debug']).default('info'),
  })
  .superRefine((val, ctx) => {
    // At least the default provider's key must be present outside of tests.
    if (val.NODE_ENV !== 'test') {
      if (val.DEFAULT_AI_PROVIDER === 'anthropic' && !val.ANTHROPIC_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ANTHROPIC_API_KEY'],
          message: 'ANTHROPIC_API_KEY is required when DEFAULT_AI_PROVIDER=anthropic',
        })
      }
      if (val.DEFAULT_AI_PROVIDER === 'openai' && !val.OPENAI_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['OPENAI_API_KEY'],
          message: 'OPENAI_API_KEY is required when DEFAULT_AI_PROVIDER=openai',
        })
      }
    }
  })

export type Env = z.infer<typeof envSchema>

function parseEnv(): Env {
  const parsed = envSchema.safeParse(process.env)

  if (!parsed.success) {
    // Fail fast with a readable report — no logger yet (it depends on env).
    const issues = parsed.error.issues
      .map((i) => `  • ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n')
    // eslint-disable-next-line no-console
    console.error(`\n❌ Invalid environment configuration:\n${issues}\n`)
    process.exit(1)
  }

  return parsed.data
}

export const env = parseEnv()

export const isProd = env.NODE_ENV === 'production'
export const isDev = env.NODE_ENV === 'development'
export const isTest = env.NODE_ENV === 'test'
