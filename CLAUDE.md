# CLAUDE.md — AI Blogging Backend

Guide for working in this repo. Keep it current when architecture changes.

## MANDATORY TECHSAHI QUALITY RULES (read before any change)

1. Read `TECHSAHI_QUALITY_STANDARDS.md`. It is the same file in both repos; edit both copies together.
2. Follow all established editorial, SEO, design, performance and accessibility standards.
3. Never lower existing website quality for convenience or development speed.
4. Never publish low-quality, repetitive, generic or factually unverified articles.
5. Never fabricate sources, statistics, product testing or personal experiences.
6. Preserve existing SEO, responsive design and functionality.
7. Run the relevant checks after implementation:
   - `npm run quality` in each repo;
   - frontend `npm run quality:check` against a local `next start` or production;
   - backend `npm run quality:content` after content changes.
8. Check for regressions against `quality/score-history.md` (frontend repo) before calling a task done.

**New blog posts:**
- Follow the mandatory checklist (standards §2).
- Research reliable sources and verify every technical claim.
- Add original insight and practical value, in natural, readable language.
- Satisfy the search intent fully.
- Review the final article before publishing. The pipeline's gate never auto-publishes a failing draft.

**Pre-writing rule (mandatory):**
- **Research first.** Don't start writing. Research the topic in authoritative sources; verify facts, statistics, technical explanations, dates, prices and specs; prepare a research brief; verify that sources are authentic.
- **Separate audit.** After writing, run a separate factual audit. Remove any claim that can't be verified, or disclose the uncertainty.
- **Never publish** an article with fabricated references, unsupported statistics or major factual errors.
- **Priority:** accuracy and research quality always come before SEO, length and publishing frequency.
- **After publishing:** follow the post-publication accuracy policy (standards §7). Correct mistakes, keep the record, and keep "Updated" honest.

**Website changes:**
- Evaluate the impact on the quality baseline.
- Keep branding and UX consistent and avoid unnecessary dependencies.
- Verify mobile (390px), tablet (768px) and desktop.

**Quality gate:**
- A task is not complete if it introduces an unresolved quality regression.
- If a request conflicts with the standards, explain the conflict and propose a solution that keeps quality.
- Never manipulate quality scores. Report real improvements and regressions honestly.

## What this is
REST API for an AI-assisted blogging platform. Serves the public blog reads,
admin CRUD, auth, and an async AI article-generation pipeline. Paired with the
Next.js app in `../ai-blogging-frontend`.

## Stack
- **Node + Express 4.21** (TypeScript, compiled to `dist/`)
- **Prisma 5.22** ORM → **PostgreSQL** (Neon serverless)
- **BullMQ 5** + **ioredis** → Redis (Upstash) for job queue & rate limiting
- **Zod 3** for request validation & env parsing
- **JWT** (jsonwebtoken) access/refresh tokens; **bcryptjs** password hashing
- **@anthropic-ai/sdk** (default) / **openai** for generation
- **Cloudinary** + **Unsplash** for cover images; **Resend** for email
- **helmet**, **cors**, **rate-limit-redis**, **compression**

## Run
```bash
npm run dev        # ts-node-dev, watches src/
npm run build      # tsc → dist/
npm start          # node dist/server.js
npm run worker     # BullMQ worker — REQUIRED for AI generation & cron jobs
npx prisma db push # sync schema.prisma to the DB (no migration files yet)
npx prisma db seed # seed initial data (prisma/seed.ts)
npx prisma studio  # DB browser
```
Env is validated at boot in `src/config/env.ts` (Zod). Missing/invalid vars →
process exits with a printed list. Copy `.env.example` → `.env`.

## Layout
```
src/
  server.ts              # entry: connect DB+Redis, createApp(), listen, graceful shutdown
  app.ts                 # express app: middleware + mounts all module routers
  config/                # env.ts, database.ts (prisma), redis.ts, logger.ts
  middleware/            # auth, error, validate, rateLimit
  modules/<name>/        # feature modules (see pattern below)
  queues/                # postGeneration.queue.ts, worker.ts, connection.ts
  utils/                 # errors.ts, apiResponse.ts, asyncHandler.ts, text.ts
  types/                 # express.d.ts (req.user), auth.ts
prisma/                  # schema.prisma, seed.ts, migrations/ (empty — using db push)
tests/                   # jest
```

## Module pattern (`src/modules/<name>/`)
Each module = `*.routes.ts` → `*.controller.ts` → `*.service.ts` + `*.validator.ts`
(Zod schemas). Routes attach middleware; controllers are thin (`asyncHandler` wraps
them); services hold logic + Prisma calls. Modules: `auth`, `posts`, `categories`,
`tags`, `ai`, `scheduler`, `campaigns`, `newsletter`, `revalidation`, `sitemap`, `health`.

## Content rules — READ FIRST for any article work
Every article (AI-generated, hand-written, or fixed by an assistant) must follow
**`docs/content-rules.md`** and **`TECHSAHI_QUALITY_STANDARDS.md` §2/§7**: research first, never invent
facts/sources/testing/experience, cite sources inline + a Sources section, and pass the review.

**Pipeline** (`ai/ai.service.ts` `generateArticle`):
1. **Duplicate-topic check:** a duplicate skips generation without retry.
2. **Research** (`ai/research.ts`, `RESEARCH_AI_MODEL` = Haiku 4.5 by default, at most 3 searches and 3 fetches): a brief,
   and facts with source, publisher, date and a quote checked against the fetched page, plus benchmark
   context, disagreements and gaps.
3. **Insufficient research:** no article is written (`GenerationStoppedError`, logged; the campaign
   item fails). It is **not retried**, and neither are credit or auth errors (`worker.ts`), because
   retries bill again.
4. **Writing:** done on the writer model, only from the sheet.
5. **Review** (`ai/review.ts`). With `AUTO_REVIEW=false` (default), only the free checks run at
   generation and the post is saved as *not reviewed*; the editor's **Run review** does the full,
   paid review:
   - the deterministic gate (`ai/quality.ts`);
   - the claim-by-claim source check (`ai/factcheck.ts`: figures vs cited page text, never HTTP 200
     alone);
   - the benchmark attribution check;
   - a separate fact-check pass (advisory);
   - the editorial checklist.

   The result is PASS / NEEDS_REVISION / FAIL (`decideReview`).
6. **Saving:** the post is saved with `reviewStatus` and an `ArticleReview` row (reasons, claims,
   research).

**Production setup (Dec 17, web research Dec 23, cross-check + auto-publish Dec 24):**
- Research, the fact check and the checklist run on the free local model (Ollama Qwen3.5 on the VM,
  `providers/local.provider.ts`). `WRITER_PROVIDER` picks who writes (`anthropic` = Haiku, used in
  production; `local` = free 9B, which writes sections one at a time). See `DEPLOYMENT.md` → Local AI.
- **Web research** (`WEB_RESEARCH=true`, `ai/research.web.ts`): a controlled tool-calling loop. The 4B
  plans searches and picks pages *by number*; the code enforces the rules: only opened pages are cited,
  a fact needs its quote on the page, searches/reads are capped, and primary sources are read first.
  - Search (`ai/websearch.ts`, Redis-cached 24h): SearXNG on 127.0.0.1:8888 (`SEARXNG_URL`, systemd
    `searxng`), Bing RSS, Google News RSS (coverage + dates), arXiv, and Ollama web search if
    `OLLAMA_API_KEY` is set. The keyless endpoints are unofficial and may change.
  - Pages (`ai/webpage.ts`): Readability text, author, published/updated dates (JSON-LD/meta), reference
    links, source kind (government/research/standards/official/news/reference/other).
  - Minimum (`assessResearch`): 5 quote-verified facts from 3+ pages, 2+ publishers, 1+ primary source.
    Facts on prices/specs/benchmarks from pages over 18 months old are dropped as outdated; facts that
    disagree across publishers go to "disagreements".
- **Evidence:** `WebSource` (pages read, with text) and `ClaimRecord` (claim, URL, passage, status
  VERIFIED/PARTIAL/UNSUPPORTED/CONTRADICTED/OUTDATED, confidence, source date) per post (`ai/claims.ts`,
  `ai/evidence.service.ts`).
- **Review extras:** copied wording vs sources, repeats of existing posts, repeated/run-on sentences,
  outdated claims. With `AUTO_REVIEW`, the flagged claims are revised automatically (2 rounds with a
  hosted writer, 1 with the local one); a round is kept only if it reviews at least as well.
- **Cross-check** (`ai/crosscheck.ts`, after writing, free): every sourced claim with a figure is searched
  again and checked on a site other than the one it cites (numbers first, the 4B judges unclear
  passages). CORROBORATED / SINGLE_SOURCE (own primary page only) / CONTRADICTED / NOT_FOUND, saved as
  ClaimRecords stage `crosscheck`. A contradiction, or most claims unconfirmed, blocks PASS. Also runs in
  `rerunReview` for posts with stored research.
- The daily job is `daily-local-article`, 01:30 IST plus an 08:30 IST catch-up; it ranks stories by
  Google News publisher coverage and keeps trying topics until `DAILY_ARTICLES` pass (held drafts don't
  count). With `DAILY_AUTO_PUBLISH=true` a passing article is SCHEDULED for 09:00/13:00/18:00 IST (then
  2 h apart) and `publish-scheduled` puts it live; everything else stays a DRAFT.
- The local provider never falls back to a paid API, and scheduled jobs use `WRITER_PROVIDER`.

**Approval and publishing:**
- With `REQUIRE_EDITOR_APPROVAL=true` (default), nothing AI-generated goes live without
  `POST /admin/posts/:id/approve`. Admin UI: Edit post → Editorial review → Approve & publish.
- Publish and update to PUBLISHED/SCHEDULED require PASS for AI posts. An ADMIN can override with a
  note, which is recorded.
- After a human edit, run `POST /admin/posts/:id/review` to re-review.
- Review status is written with raw SQL (`setReviewStatus`) so reviews never bump `updatedAt`.

**Post-publication:**
- `recheck-published` (manual: Admin → Scheduler; 5 posts per run, most-read first, no API cost)
  re-checks live posts and flags NEEDS_REVISION. It never unpublishes.
- **Cost lesson (Dec 16):** Sonnet research at high effort, plus an always-insufficient rule and 3
  retries per topic, emptied the Anthropic balance in a day. Keep research cheap, never retry paid
  failures, and leave paid review manual.
- `cleanup-drafts` no longer deletes anything; it only reports stale drafts.

**Tests:** `tests/unit/pipeline.test.ts`, `factcheck.test.ts` and `quality.test.ts` cover the
decisions. `npm run quality:content -- --claims` runs the claim check over every post.

## Routing — IMPORTANT
Routers mount at **ROOT, no `/api` prefix** (the frontend hardcodes this).
- Public: `GET /posts`, `/posts/:slug`, `POST /posts/:slug/view` (reader view count), `POST /contact` (contact form), `/categories`, `/tags`, `/health`, `/sitemap.xml`, `/rss.xml`, `/robots.txt`
- Auth: `POST /auth/{register,login,google,refresh,logout,logout-all}`, `GET /auth/me`
- Admin posts: `GET/POST /admin/posts`, `GET/PATCH/DELETE /admin/posts/:id`, `POST /admin/posts/:id/publish`
- Admin taxonomy: `POST/PATCH/DELETE /admin/categories/:id?`, same for `/admin/tags`
- AI: `POST /admin/ai/generate`, `GET /admin/ai/jobs/:id`, `GET /admin/ai/logs`
- Scheduler (ADMIN): `.../admin/scheduler/cron-jobs*`, `POST /admin/scheduler/maintenance/:task/run`
- Campaigns (ADMIN/EDITOR): `GET/POST /admin/campaigns`, `GET/DELETE /admin/campaigns/:id`, `PATCH/DELETE .../items/:itemId`, `POST .../items/:itemId/regenerate`, `POST .../:id/schedule`, `POST .../:id/cancel`
- `POST /admin/revalidate` (ADMIN) — triggers frontend ISR webhook

## Auth & roles
- `requireAuth` verifies the Bearer access token, sets `req.user` ({id,email,role}).
- `requireRole('ADMIN','EDITOR')` gates writes. **DELETEs and all scheduler/revalidate
  routes are ADMIN-only**; other `/admin` writes allow EDITOR too.
- Role is computed from the `ADMIN_EMAILS` allowlist on every login/OAuth
  (`resolveRole` in `auth.service.ts`) — whitelisted ⇒ ADMIN, else EDITOR.
- Access token ~15m; refresh token 7d, stored in `RefreshToken` (rotation + reuse
  detection), delivered as an httpOnly cookie.

## Response contract
Success: `{ success: true, data: <T>, meta?: { page, limit, total, totalPages } }`
Error: `{ success: false, error: { code, message, details? } }` where `details.fieldErrors`
holds Zod validation errors. Error classes in `src/utils/errors.ts`
(`BadRequestError`, `NotFoundError`, `ConflictError`, `UnauthorizedError`, …);
the error middleware maps Zod + Prisma (P2002→409, P2025→404, P2003→400).

## Prisma models
`User` (role, provider, googleId), `Post` (status: DRAFT|SCHEDULED|PUBLISHED|ARCHIVED,
slug unique, views, readingTime, SEO fields, isAIGenerated + aiProvider/aiModel,
relations author/category/tags), `Category`, `Tag` (M:N `PostTags`), `CronJob`
(cronExpression + `config` Json), `GenerationLog` (tokens/cost/duration/status),
`RefreshToken`, `Newsletter`. Enums: `Role`, `Provider`, `PostStatus`.

## AI pipeline
`POST /admin/ai/generate` enqueues a BullMQ job (queue `post-generation`, 3 retries,
backoff) → **the separate `npm run worker` process** runs outline → sections → FAQ →
SEO → cover image, writes a `Post` (isAIGenerated) and a `GenerationLog`. Poll
`GET /admin/ai/jobs/:id`. Cron jobs (`CronJob`) enqueue the same pipeline on schedule.
Without the worker running, jobs stay `waiting`.

## Topic campaigns
`POST /admin/campaigns` (seed topic + `researchMode` WEB_SEARCH | GOOGLE_TRENDS + days)
queues a `campaign-research` job on the `scheduler` queue → `research/` finds trending
angles (Claude `web_search` tool, or `google-trends-api` + LLM), dedupes against existing
post titles, writes `CampaignItem`s → status READY. After review, `/schedule` assigns
`slotAt` per item (`schedule.ts`, timezone-aware) and adds one **delayed** `generate-post`
job per item (`jobId campaign-item-<id>`, runs ~1h before its slot). `generateArticle`
takes `angle` + `scheduledFor` → saves SCHEDULED, and `publish-scheduled` makes it live.
Cancel removes delayed jobs and pulls not-yet-live posts back to DRAFT.
`researchMode: MANUAL` + `topics[]` skips research: items are created directly and the
campaign starts READY (slots default to 09:00, 11:00, … one per topic, max 8/day).

Article prompts (`modules/ai/prompts/`): a research fact sheet comes first; length follows the article
type chosen by research (news 2–3 H2s, explainer 3–5, tutorial/comparison 4–6; no padding), a 40–60
word direct-answer intro, FAQs only when useful (0–3), inline source links and a `## Sources` list,
and no invented first-hand claims or live-data sections.
Readers are in India, the US and the UK (US English). Product guides put India first: Indian configs, approx. INR
price and where sold (sourced), then US/UK prices; store links are Amazon.in · Flipkart · Amazon US by default
(`IN_FIRST`), India-only for India topics, Amazon US/UK when the topic names those markets.
Products are written as `[[buy:Name]]` and `ai/links.ts` turns them into Amazon/Flipkart search links
(affiliate IDs via `AMAZON_TAG_*` / `FLIPKART_AFFILIATE_ID`; US tag alone = one OneLink amazon.com link;
`npm run affiliate:retag` tags older posts); prices are "around $X" list prices (Amazon policy); other links are checked and
dead ones unlinked before saving. Campaign research leans 70%+ towards US/UK and gets
`getAudienceInsights()` (GA + Search Console: which posts/searches bring US/UK readers).

## Gotchas
- No `/api` prefix — don't add one.
- Neon: use a pooled URL for the app; `prisma db push` targets whatever `DATABASE_URL`
  points at (currently the `production` branch).
- AI/cron do nothing unless the worker process is up.
- Every generation/research prompt includes `dateContext()` (`prompts/system.ts`) — otherwise models write from their training cutoff ("Best phones 2024"). Add it to any new prompt.
- `@anthropic-ai/sdk` ≥1.x sends API version 2026-10-21, which rejects `temperature` — the Anthropic provider doesn't forward it.
- `REVALIDATE_SECRET` must match the frontend's for ISR webhooks to authenticate.
- `triggerRevalidation` also notifies search engines: IndexNow (Bing, DuckDuckGo, Yandex…; key served by
  the frontend at `/indexnow-key.txt`) and a sitemap re-submit to Google via the Search Console API
  (throttled to once per 30 min, `modules/seo/`). Google's Indexing API is NOT used — Google only allows
  it for job-posting/livestream pages. `npm run seo:notify-all` submits everything once (e.g. after deploy).

## Project status & history
Full session log (what was built, decided and left open): `docs/claude-session-history.md`.
Update it when you finish a significant piece of work.

- **Done:**
  - topic campaigns, including the MANUAL "my topics" daily workflow
  - concise article prompts
  - Unsplash covers with credit
  - rate-limit, 422 and slug fixes (merged to `master`)
- **Deployed:** an Oracle Always Free VM runs the API, worker and frontend (pm2 + Nginx + Let's Encrypt).
  - Site: https://techsahi.com, API: https://api.techsahi.com
  - Process and runbook: **`DEPLOYMENT.md`**
- **Open:**
  - baseline Prisma migration
  - reserve the VM's public IP
  - free AI cover images (not built)
  - duplicate-post cleanup
  - end-to-end admin UI test

## Working rules (learned the hard way)
- **Repos are public — never commit `.env`, keys, or raw Claude transcripts** (they contain
  secrets). Commit summaries only.
- `DATABASE_URL` is the **production** Neon branch: AI test posts should be `autoPublish: false`
  (drafts); never delete data without asking.
- The production worker runs on the VM (pm2 `worker`) and consumes the shared Upstash queues,
  so don't also run `npm run worker` locally. If you must run one for local testing, run it in
  the user's own terminal. Started from a Claude session it gets killed under memory pressure.
- Deploy only via `../oracle-deploy/server/deploy.sh`. It builds `origin/master`, so merge and
  push first. See `DEPLOYMENT.md`.
- Only `ADMIN_EMAILS` get ADMIN on login; other accounts are EDITOR (no scheduler/deletes).
  Role is set at sign-in, so re-login after changing it.
- New prompt? Include `dateContext()`; keep articles concise; no invented first-hand claims.
- Default branch is `master`; do feature work on a branch.
