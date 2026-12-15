# Claude Code session history — AI blog / TechSahi (Dec 7–15, 2026)

Summary of the long Claude Code sessions across `ai-blogging-backend`, `ai-blogging-frontend` and the
local `oracle-deploy/` folder. It exists so that context survives if local Claude history is lost.

**The raw transcript is NOT committed.** It contains live API keys and these repos are public. A redacted
local copy lives outside git (see "Where things are"). This file records what was built, decided, deployed
and left open. It is the same file in both repos.

---

## 0. Where things are (quick reference)

| What | Where |
|---|---|
| Live site | https://techsahi.com (Next.js, pm2 `web`) |
| Live API | https://api.techsahi.com (Express, pm2 `api` + `worker`) |
| Server | Oracle Cloud Always Free VM `blog-backend`, A1.Flex 2 OCPU/12 GB, Ubuntu 24.04 ARM, ap-mumbai-1, IP `80.225.238.85` (not reserved) |
| SSH | `ssh -i ~/.ssh/oracle_blog ubuntu@80.225.238.85` (key only on the owner's Mac) |
| Deploy | `~/Desktop/Blog/oracle-deploy/server/deploy.sh [all\|backend\|frontend] [--keep-env]`. It builds `origin/master`. See `DEPLOYMENT.md` |
| Domain / DNS | `techsahi.com` at Hostinger (hPanel). DNS: `A @`, `A api` → server; `CNAME www` → apex; ImprovMX MX/SPF; Resend DKIM + `send`/`rsend` CNAMEs + `_dmarc p=none`; Google site-verification TXT |
| Email in | `hello@` + catch-all `@techsahi.com` → owner's Gmail, via ImprovMX (free forwarding) |
| Email out | Resend (domain techsahi.com verified, region Tokyo), `FROM_EMAIL=hello@techsahi.com`, newsletter confirmations |
| Google account | **Everything uses the owner's personal Gmail.** Never use the work email for this project |
| Google Cloud | Personal project "Youtube" (`active-dahlia-374707`): OAuth client "aiBlog" (Testing mode, test user = owner's Gmail), GA Data API enabled, service account `techsahi-ga-reader` (no roles) |
| Google Analytics | Account "TechSahi" (420135755), property techsahi.com (`569438452`), stream `G-JNTS778KCD`. Optional data sharing is off |
| Search Console | Domain property `techsahi.com` verified by DNS TXT; `https://techsahi.com/sitemap.xml` submitted. Manual actions: none (the domain had a previous owner around 2018). Service account `techsahi-ga-reader` is a delegated **owner** (added via the Site Verification API — the UI rejects service accounts); the backend reads US/UK queries and re-submits the sitemap on publish |
| Bing | Bing Webmaster Tools, imported from Search Console (owner's Gmail). Sitemap submitted; IndexNow key served at `/indexnow-key.txt` |
| Redis | Local `redis-server` on the VM (localhost only, noeviction, AOF). Upstash's free 500k requests/month ran out on Dec 14 and broke sign-in/API |
| Raw transcript backup | `~/Desktop/Blog/claude-history/` on the owner's Mac: secret-redacted copies, outside every git repo |

---

## 1. Getting the local stack running (Dec 7–9)
- **Redis:** the Upstash database had been deleted. A new one was created, with a TLS URL in `REDIS_URL`.
- **Anthropic key:** a new key went into `.env`. The default model is `claude-haiku-4-5-20251001`.
- **Worker:** it must run for AI generation and scheduling. It's now the pm2 `worker` on the VM, so **don't run a second worker locally**.
- **Frontend dev:** use `npm run dev`. A stale `next start` build once hid weeks of changes.

## 2. Features built
- **Topic campaigns** (New Post → "From topic (AI)"):
  - Modes: MANUAL (paste topics), Web search, Google Trends.
  - Posts go into scheduled daily slots as delayed BullMQ jobs and auto-publish.
- **Concise article prompts:**
  - About 1,000–1,300 words: 4–5 H2s, a 50–80-word intro, 3 FAQs.
  - No invented first-hand claims.
  - `dateContext()` goes into every prompt.
- **Unsplash covers** with the credit stored in `Post.coverImageCredit` and shown under the cover.
- **Admin analytics** (Dec 13). `/admin/analytics` keeps BOTH:
  - **Website traffic** from GA4: backend `GET /admin/analytics/ga?range=7d|28d|90d`, using `@google-analytics/data` with the service-account key in `GA4_CREDENTIALS_BASE64` and a 10-minute Redis cache. It shows realtime, KPIs, a daily chart, top pages, sources, countries and devices.
  - **Content & AI** stats from the database.
  - The dashboard also gained a "Visitors (7 days)" tile.
- **GA tracking:** the tag is on public pages only. A `GoogleAnalytics` component sets Google's `ga-disable` flag on `/admin` and `/login`.
- **Typography:** article and static-page text and titles use **Source Serif 4** (`--font-reading`) with line-height 1.7. The UI stays Inter; cards stay Playfair.
- **SEO and AdSense prep:**
  - `/server-sitemap.xml` proxies the backend sitemap. Before this fix, post URLs weren't in any sitemap.
  - The legal pages' "Template" banners were removed.
  - The AdSense loader and verification meta are inactive until `NEXT_PUBLIC_ADSENSE_CLIENT` is set.
  - Each post page now has exactly one `<h1>`.
- **API binds to 127.0.0.1 in production** (`HOST` env), so it's reachable only through Nginx.

## 3. Bugs fixed (selection)
| Problem | Fix |
|---|---|
| Anthropic SDK 1.x rejects `temperature` | The provider no longer sends it |
| 429s locally; SSR sharing one IP budget | Localhost skipped in dev; SSR sends `x-internal-key` |
| Dashboard 422 (`limit=100`) | Admin list allows up to 100 |
| Slugs containing "indian-rupee" | Currency symbols stripped |
| Sitemap listed 0 posts | `server-sitemap.xml` + next-sitemap `additionalSitemaps` |
| AdSlot blank if the script loaded late | Push onto the `adsbygoogle` queue |
| Duplicate title / two h1s on some posts | Drop the leading `# title` in `MarkdownContent`; render h1 as h2 |
| VM unreachable (connection refused) | The VCN had no internet gateway; added IGW + route + ingress 22/80/443 |
| Frontend deploy gives ~1 min of `/admin` 500s | Known: `npm ci` runs in place. Zero-downtime release folders not done yet |

## 4. Deployment history (Dec 11–13)
1. **Hosting choice:** the Oracle Always Free VM, picked because it's free with commercial use (ads) allowed. Vercel Hobby forbids ads.
2. **Getting the VM:** A1 capacity in Mumbai was exhausted, so a local retry script (`oracle-deploy/launch-a1.sh`, plus a local dashboard on :8765) got the VM after 23 rounds.
3. **First live URLs:** `80-225-238-85.sslip.io` (site) and `api.` (API), via Let's Encrypt.
4. **Domain:** `techsahi.com` was bought at Hostinger. `www` and the old sslip names 301-redirect to it.
5. **Certificates:** one Let's Encrypt cert covers `techsahi.com`, `www` and `api`, with webroot renewal.
6. **Docs:** `DEPLOYMENT.md` was added to both repos.

## 5. Content actions (production DB)
- **Archived on Dec 13** (status ARCHIVED, not deleted; reversible): 8 weak posts.
  - 5 "Site Admin" seed posts.
  - A duplicate "Best Camera Phones Under 30K" (`-2`).
  - 2 outdated "Best 5 Phones 2024" posts.
- **Result:** 13–14 posts are published.
- `ADMIN_EMAILS` = the owner's personal Gmail.

## 6. Decisions
- **One domain** (techsahi.com) with categories. Separate per-topic domains were rejected as bad for SEO and authority.
- **Database:** production schema changes use `prisma db push`, and the Neon DB in `.env` is production. A baseline migration is still to do.
- **Free AI image generation:** discussed, not built.
- **No commits or pushes unless the owner explicitly asks.** Pushes so far were each approved.

## 7. Still open
- **AdSense:** apply at about 20–30 quality posts, then set `NEXT_PUBLIC_ADSENSE_CLIENT` and `public/ads.txt`.
- **Server IP:** reserve it in Oracle (the owner declined for now). If the IP changes, the DNS A records must change too.
- **Zero-downtime frontend deploys:** release folders + switch.
- **Prisma:** baseline migration.
- **Resend key:** consider rotating it, since it was pasted into a chat once.
- **GA access:** the APIs Explorer's access to the owner's Analytics expires by itself after 7 days. The service-account Viewer grant stays.

## 8. Commits on master (latest first, Dec 13)
- **Frontend:**
  - `b6a42ba` GA in admin + admin not tracked
  - `4d8fbe4` one h1 per post
  - `2cc2d84` Source Serif 4
  - `0a27590` DEPLOYMENT.md
  - `37118f3` sitemap/ads/legal
- **Backend:**
  - `855ebea` GA endpoint
  - `6dc0c62` DEPLOYMENT.md
  - `f8e4a35` HOST binding
  - earlier: topic campaigns, prompts, fixes (merged via PR #2)

## 9. Dec 14–15
- **Outage fix:** Upstash Redis hit its monthly request limit (BullMQ polling), so every API call and
  Google sign-in failed. Moved to Redis on the VM (`deploy.sh` overrides `REDIS_URL`; `remote-setup.sh`
  installs it). Local dev uses Homebrew Redis.
- **View counts:** `POST /posts/:slug/view` counts each IP once per post per 24h. Cards, the featured
  post and the article page show the count.
- **US/UK targeting:**
  - `/admin/analytics` shows which posts, categories and Search Console queries bring US/UK readers
    (weighted 3×).
  - Campaign research leans 70%+ US/UK and uses those insights; `geo` defaults to US.
  - Articles: 800–1,000 words, US/UK voice unless the topic names another country.
- **Links in AI articles:** `[[buy:Name]]` → Amazon US/UK (or Amazon.in/Flipkart) search links with
  optional affiliate IDs; model-written links are checked and dead ones unlinked; sections may link
  one related post.
- **SEO:**
  - Added `/api/og` share images (the route was missing, so share images 404'd), icons and manifest,
    `/rss.xml` on the main domain, `max-image-preview:large`, Article JSON-LD image and logo, and
    ~7 internal links per post.
  - Covers backfilled for 6 posts.
  - Google: indexing requested for 9 URLs; the previous owner's 2018 www sitemap removed.
  - Bing: site imported and all 31 URLs submitted.
- **Search-engine notifications:** every publish pings IndexNow and re-submits the sitemap to Google
  (throttled 30 min). Google's Indexing API is deliberately not used (job/livestream pages only).
- **Cron jobs:** topics rotate per run; schedules run in `CRON_TIMEZONE` (Asia/Kolkata).
