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

## 10. Affiliate links — PAUSED (Dec 15)
The owner paused this before signing up anywhere. **No affiliate account exists yet**, so store links
earn nothing today.

**Already built (backend):**
- AI articles turn `[[buy:Name]]` into Amazon (or Amazon.in/Flipkart) **search** links, and append
  `tag=` / `affid=` from `AMAZON_TAG_US`, `AMAZON_TAG_UK`, `AMAZON_TAG_IN` and `FLIPKART_AFFILIATE_ID`
  (all empty now). A disclosure line is added automatically when links carry an ID.
- **OneLink mode:** with only `AMAZON_TAG_US` set, each product gets one "Check price on Amazon" link to
  amazon.com, and Amazon's OneLink sends UK (and other) visitors to their local store.
- `npm run affiliate:retag` (dry run) / `-- --apply` adds the IDs to store links in older posts.
  On Dec 15 one published post had untagged Amazon links (`best-laptops-2026-top-5-picks-and-buying-guide`).
- Prompt rule: prices only as approximate list prices ("around $799"). Amazon doesn't allow quoting its
  live prices without its API.

**Chosen approach (best margin):**
1. **Amazon Associates directly.** US first, then UK, joined with OneLink (US Associates Central → Tools →
   OneLink). Direct keeps 100% of Amazon's commission; Skimlinks/Sovrn take a cut and can't monetize Amazon.
   New accounts need **3 qualifying sales within 180 days** or Amazon closes them.
2. **Skimlinks as the catch-all** for other stores (Walmart, Best Buy, Currys, Argos…; it keeps ~25%).
   Stores that start selling can later be joined directly through Impact (Walmart, Best Buy, Target) or
   Awin (Currys, Argos, Etsy) for the full rate.
3. India later: Amazon.in Associates and Cuelinks (Flipkart, Myntra, Nykaa).
- Amazon's product API is now the **Creators API** (PA-API 5 was retired in 2026). It needs ~10 sales in 30
  days, so tagged search links are the right approach until then.

**To resume:**
1. The owner signs up at affiliate-program.amazon.com with **their personal Amazon account**. On Dec 15
   Amazon's sign-in page had the owner's *work* email pre-filled; never use that for the blog. Claude fills
   profile fields only. The owner does the password, phone PIN, Operating Agreement, payment and tax.
   Store ID idea: `techsahi` (→ `techsahi-20`).
2. Set `AMAZON_TAG_US` (+ `AMAZON_TAG_UK` if not relying on OneLink) in the backend `.env`, deploy the
   backend, then run `npm run affiliate:retag -- --apply` on the server.
3. After Skimlinks approves the site, add its snippet as a `<Script>` on public pages only (not `/admin`),
   behind an env var such as `NEXT_PUBLIC_SKIMLINKS_ID`.

## 11. AdSense readiness pass (Dec 15)
- **Audit:**
  - One live post was the AI's refusal text (Nano Banana).
  - One described likely invented events (December cyberattacks).
  - Phone and laptop guides had invented first-person testing.
  - 27/29 posts had no sources.
  - 6 duplicate clusters.
  - Empty "Advertisement" boxes; a Privacy Policy claiming AdSense and a consent banner that didn't exist; a generic About page; a mailto-only contact form.
- **Content:**
  - 8 posts **archived** (not deleted), each 308-redirected to the post that now covers the topic (`next.config.ts`).
  - The 21 kept posts were fact-checked with web research: errors fixed, invented passages removed, unsourced stats sourced or cut, real sources inline plus a Sources list.
  - Tags cleaned (template leftovers removed); phone and laptop guides moved to Gadgets; category descriptions added.
  - Backup of all posts taken first (in the session scratchpad).
- **Permanent content rules:** `ai-blogging-backend/docs/content-rules.md`.
  - The generator now researches first (`ai/research.ts`, web-search fact sheet) and writes only from that.
  - Every article passes `ai/quality.ts`: refusal text or invented experience fails the job; unverified or weak posts are saved as DRAFT, never published.
- **Site:**
  - Accurate legal pages; About explains the editorial process and AI use; ad slots render nothing without AdSense.
  - Organization/WebSite/Person JSON-LD; homepage h1 and metadata.
  - Thin tags (<3 posts) and empty categories are noindex.
  - Pagination has self-canonical links; post pages are ISR-cached.
  - `POST /contact` with honeypot and rate limit.
  - Accessible mobile menu; no public Sign in.
  - HSTS (nginx) and Permissions-Policy.
- **Open:**
  - A missing `/blog/<slug>` returns 200 with noindex (cause not found).
  - The editor bio needs real details from the owner.
  - Set up a consent message (AdSense Privacy & messaging) when applying.
  - Publish 5–10 more researched posts before applying.

## 12. Final AdSense round (Dec 15, evening)
- **Gate gap found:** two posts generated by the OLD pipeline just before the deploy were published by the scheduler without checks. Scheduled AI posts are now re-checked before going live (fail → DRAFT).
- **The gate works in production:** the first post generated after the deploy (Bun vs Node.js) was held as DRAFT for 4 unsourced-figure paragraphs.
- **Stricter gate:**
  - any unsourced figure → DRAFT
  - links not found by the research (possible fabricated citations) → DRAFT
  - missing/empty sections or cut-off output → job fails
  - `tests/unit/pipeline.test.ts` runs the whole workflow end to end.
- **Excerpts:** they no longer contain raw URLs (the `deriveExcerpt` bug).
- **Prompts:** product guides are India-first (Indian config, approx. INR price, where sold, sourced) and then US/UK. Every figure is linked in its paragraph; at least one practical element per article. Store links are Amazon.in · Flipkart · Amazon US by default.
- **Content:** all 23 published posts got a second research pass (India pricing for product guides; the 2 unchecked posts fully fact-checked). 5 duplicate/missing covers replaced. The camera-phones guide was retitled because no pick is under ₹30k after 2026 price rises.
- **Frontend:** the mobile featured card no longer clips its title.

## 13. Permanent quality system (Dec 16)
- **`TECHSAHI_QUALITY_STANDARDS.md`** (identical in both repos):
  - 16 permanent rules and the pre-publication checklist, each item mapped to what enforces it;
  - the change process;
  - a 100-point scoring rubric with measurable criteria; unverified criteria score 0;
  - the design baseline.
  - Both CLAUDE.md files start with the mandatory rules block.
- **Automated checks:**
  - frontend:
    - `quality:check` (crawl: links, metadata, canonicals, JSON-LD, alt text, h1, sitemap, robots, score signals);
    - `quality:responsive` (Chrome DevTools emulation at 390/768px, no dependencies);
    - `quality:lighthouse` (best of 2, compared with the baseline);
    - `quality:score`;
  - backend: `quality:content` (the gate over all live posts, plus sources, internal links, product guides, placeholder authors and duplicate titles);
  - `npm run quality` in both repos, and GitHub Actions CI;
  - `deploy.sh` runs the crawl after each frontend deploy.
- **Gate:** the editorial checklist also scores `practicalValue`. The system prompt has a QUALITY BAR block.
- **Frontend fixes:**
  - **Performance:** public pages no longer load the session or React Query code.
  - **Search:** server-rendered, so it works without JavaScript.
  - **Homepage:** articles no longer repeat across sections.
  - **Listings:** empty categories are hidden from the /blog filters; listing card titles are h2 (heading order); paginated pages get unique descriptions.
  - **Article pages:**
    - wide tables scroll inside their own box (the laptops guide was scrolling sideways on phones);
    - the article column is capped at 720px on tablets;
    - the duplicate TOC label is gone;
    - the copy button is visible on touch devices;
    - WhatsApp share added;
    - Unsplash credit is linked.
  - **Metadata:** rendered in `<head>` for every client (`htmlLimitedBots`).
  - **Branding and accessibility:** Popular-list contrast fixed; footer labels changed; "YourBlog" fallback replaced.
- **Backend:** the sitemap lists indexable tags (3 or more posts) and author pages; the RSS feed is titled TechSahi.
- **Content:**
  - the camera-phones guide was rebuilt with real under-₹30k picks;
  - the Bun vs Node.js draft was fully sourced and published;
  - the laptop guides' last two unsourced sentences were fixed;
  - 3 spot-checked posts were improved (AI in mobile rewritten);
  - author renamed "Tejasvi Kumar" (founder and editor), and the "Site Admin" placeholder's live post was moved to him.
- **Scores:** see `ai-blogging-frontend/quality/score-history.md`.
