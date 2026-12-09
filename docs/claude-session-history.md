# Claude Code session history — AI blog (Dec 7–10, 2026)

Summary of a long Claude Code session across `ai-blogging-backend` and
`ai-blogging-frontend`. The raw transcript is **not** committed. It contains
live API keys and these repos are public. This file records what was built,
what was decided, and what is still open.

## 1. Getting the local stack running
- **Redis:** the old Upstash database had been deleted (`ENOTFOUND`). A new Upstash DB was created, and the TCP URL is in `REDIS_URL` as `rediss://…` (TLS).
- **Anthropic key:** a new key was added to `.env` as `ANTHROPIC_API_KEY`. The default model is `claude-haiku-4-5-20251001`.
- **Worker:** `npm run worker` must be running for AI generation, campaign research and scheduled posts. When the worker ran inside the Claude session, it was killed repeatedly for low memory. **Run it in your own terminal.**
- **Frontend:** port 3000 was serving an old `next start` build from Sep 23, so none of the new UI was visible. It's now run with `npm run dev`.

## 2. Features built

### Topic campaigns: New Post → "From topic (AI)"
- Backend `src/modules/campaigns/` mounted at `/admin/campaigns`, plus the frontend `TopicCampaignWizard`.
- Three modes:
  - **My topics (MANUAL, default):** paste your own topics, one per line, one post each. No research cost. Slots default to 09:00, 11:00, … one per topic, max 8 a day.
  - **Web search:** Claude's `web_search` tool finds trending angles with sources. About $0.10 per run.
  - **Google Trends:** rising queries from `google-trends-api` (unofficial), with ideas written by the LLM. Under $0.01 per run, but Google can block it.
- Ideas are deduped against existing post titles, then reviewed and edited. They're scheduled into timezone-aware daily slots (default Asia/Kolkata) as **delayed BullMQ jobs**: each one generates about 1 hour before its slot, saves the post as SCHEDULED, and the `publish-scheduled` job (every 5 minutes) makes it live.
- Cancelling removes the delayed jobs and moves not-yet-live posts back to DRAFT.
- **Daily workflow the user chose:** paste the day's 5 topics, check the times and schedule.

### Article prompt rewrite (concise and honest)
- Target length is about **1,000–1,300 words**, down from about 3,200:
  - 4–5 H2 sections of 150–250 words
  - a 50–80 word intro that gives the answer first
  - 3 FAQs
  - lists and tables where they help
- No invented first-hand claims ("I tested…"), quotes or statistics, and no `[Product]` placeholders.
- No sections that need live data, such as current deals or exact prices.
- `dateContext()` is added to every prompt, so models write for the current year. Before this, they wrote "Best phones 2024".

### Cover images
- Unsplash is enabled through `UNSPLASH_ACCESS_KEY`. Cloudinary is optional and not set up yet.
- The photo credit is now stored in `Post.coverImageCredit` and shown under the cover. Unsplash's license requires it.

## 3. Bugs fixed
| Problem | Fix |
|---|---|
| New Anthropic SDK (API 2026-10-21) rejects `temperature`, so every AI call failed | The provider no longer sends `temperature` |
| `429 Too many requests` locally, because everything comes from `::1` | General limiter raised to 300 per 15 minutes; localhost skipped in dev |
| In production, server-rendered pages would share one IP budget | Next.js SSR sends `x-internal-key` (REVALIDATE_SECRET), and the backend skips the limit for those requests |
| Dashboard and Analytics got `422` (`limit=100` against a max of 50) | Admin post list allows up to 100 |
| Eight red `PostgreSQL connection … Closed` errors | Neon pooler idle disconnects; Prisma reconnects. Now logged as a warning |
| Seed post covers broken (`_next/image` 400) | Added `picsum.photos` to `images.remotePatterns` |
| Slug `…indian-rupee40000…` | Currency symbols are dropped before slugifying |
| Web-search research sometimes returned broken JSON | One cheap repair call (`research/parse.ts`) |

## 4. Decisions
- Research uses both web search and Google Trends, chosen with a toggle. A MANUAL mode was added later.
- Posts **auto-publish** at their slot. Ideas and topics are reviewed before scheduling.
- Schema changes use `prisma db push`, with no migration files yet. The Neon DB in `.env` is the **production** branch.
- Free AI image generation (Cloudflare Workers AI, Pollinations, Hugging Face) was discussed and **not built**. AI images are poor for product posts, which should keep real photos.

## 5. Still open
- **Admin access:** add the Google login email to `ADMIN_EMAILS`. That account currently signs in as EDITOR, so the Scheduler and delete actions are blocked.
- **Duplicate posts:** clean up the near-duplicates, such as two "Best 5 Phones 2024" posts and two "Best Camera Phones Under 30K" posts.
- **Laptop draft:** review and publish "Best Laptops Under ₹40,000 in India 2026".
- **Admin UI testing:** the admin panel hasn't been tested end to end in the browser, because it needs a manual sign-in.
- **Migrations:** the production migrations gap means `prisma migrate deploy` has nothing to apply. Create a baseline migration before deploying.
- **Deployment (paused):** the options compared were the Oracle Cloud Always Free VM (best free and always on; API, worker and Redis together), GCP e2-micro, and Render free (sleeps; worker would need to run in-process plus an uptime pinger). Watch Upstash free-tier command usage, because an idle BullMQ worker still polls. For the frontend, note that Vercel Hobby doesn't allow commercial use, which includes a blog with ads.
- **Merge:** merge the `feature/topic-campaigns` branches into `master` in both repos.

## 6. Commits (branch `feature/topic-campaigns`)
**Backend**
1. Upgrade Anthropic SDK to 1.12 and stop sending temperature
2. Rewrite article prompts: concise, dated, no invented claims
3. Add topic campaigns: research or paste topics, schedule AI posts
4. Store the Unsplash photo credit on AI posts
5. Fix rate limiting, admin post list limit and Neon idle-close noise
6. Drop currency symbols from slugs
7. Document campaigns, prompts and SDK gotchas in CLAUDE.md

**Frontend**
1. Add "From topic (AI)" tab to New Post for scheduled AI posts
2. Show the cover photo credit and allow picsum seed images
3. Send x-internal-key on server-side API fetches
4. Hint when no categories exist in the post form
5. Document campaigns API client and hook in CLAUDE.md
