# TechSahi Quality Standards

> **Permanent.** This file applies to every change to techsahi.com: code, design, content, prompts and
> configuration. An identical copy lives in both repos (`ai-blogging-frontend/` and
> `ai-blogging-backend/`). Edit both copies together; `npm run quality:check` fails if they differ.
> The detailed editorial rulebook is `ai-blogging-backend/docs/content-rules.md`. This file
> sets the bar, and that one explains how to meet it for articles. If the two ever disagree, the stricter rule wins.

## 1. Permanent rules

1. Never publish content below the established editorial standard (§2).
2. Never sacrifice quality for publishing frequency. A held draft is better than a weak post.
3. Never generate repetitive or generic articles. Every article must add something a reader can't get from the top search result: a worked example, a decision checklist, India-specific details, or a correction of a common misconception.
4. Never publish unverified technical claims.
5. Never fabricate references, statistics, benchmarks, prices, test results, ratings, reviews, author credentials or personal experience.
6. Never introduce duplicate titles, meta descriptions or canonical URLs.
7. Never break existing responsive layouts (390px phone, 768px tablet, desktop).
8. Never remove useful SEO functionality: canonicals, JSON-LD, sitemap, robots, IndexNow, noindex on thin pages, redirects for retired URLs.
9. Never introduce unnecessary JavaScript or CSS. Public pages ship no admin or session code.
10. Never introduce accessibility regressions.
11. Never introduce broken internal links.
12. Never create inconsistent branding. The name is **TechSahi** and the tagline is "Clear, practical guides to AI, software and gadgets".
13. Never introduce contradictory legal statements. Privacy, Terms, Disclaimer and About describe only what the site actually does. Update them in the same change that adds ads, affiliate tags, tracking or data collection.
14. Never degrade Core Web Vitals without a justified, approved reason.
15. Never reduce existing functionality without explicit justification.
16. Never manipulate the quality score. A worse site must get a worse score.
17. **Accuracy priorities (Dec 22, 2026)**, enforced in topic selection, the writer prompts and the review:
    - **Accuracy over impressive statistics.** Leave out a number rather than overstate it. Keep "up to", ranges and conditions as the source states them.
    - **Primary sources over unsupported secondary claims.** Cite the official or original page first. A company's figures about its own product are attributed claims ("OpenAI says…"), never independent results.
    - **Verifiable examples and transparent benchmark methodology.** Examples come from the sources or are clearly generic, with no made-up names or results. A benchmark needs who ran it, on what and how, or it stays out.
    - **No invented model capabilities or company case studies.** Capabilities are described only as sources state them. Vendor customer stories, case studies, listicles, editorials and teasers are not article topics.

## 2. Research, review and approval (every article)

**Research before writing (non-negotiable).** Production uses the free local model (Qwen3.5 on the VM,
`ai/research.local.ts`): sources come from official feeds, the pages are downloaded, and each fact's quote must
appear in that text. With a paid provider, `ai/research.ts` (`RESEARCH_AI_MODEL`, at most 3 searches and 3 page reads):
1. Search, then fetch and read the key source pages.
2. Produce a research brief: objective, audience, search intent, original value, and what must not be
   said.
3. Build a fact sheet where every fact has its source URL, publisher, date, and a short quote from the
   page. A quote counts as confirmed only when it really appears in the fetched page.
4. Record benchmarks only with who measured them, whether independent or vendor, and the environment.
   Record source disagreements and verification gaps.

**If the research is insufficient, the article is not written.** That means fewer than 3 sourced
facts, fewer than 2 independent sites, or no search intent in the brief. The reason is logged, the
campaign item is marked failed, and **it is not retried**: retries cost credit. Topics that duplicate
an existing article are skipped. An empty API balance or a bad key is never retried either.

**Review after writing (manual by default, to save API credit).**
- **At generation:** only the **free** checks run: the deterministic gate, the claim-by-claim source
  check and the benchmark check. The draft is saved as *not reviewed*.
- **The full review**, including the paid fact-check pass and checklist, runs when the editor clicks
  **Run review** in admin. Set `AUTO_REVIEW=true` to run it on every generated article.

The full review in `ai/review.ts` runs:
- the deterministic gate;
- the **claim-by-claim source check** (`ai/factcheck.ts`): every figure must appear on the page it
  cites. An HTTP 200 alone is never proof;
- the benchmark attribution check;
- a **separate fact-check pass** (a different role from the writer; advisory only, so it can only
  lower a verdict);
- the editorial checklist.

| Status | Meaning |
|---|---|
| **PASS** | Research sufficient, claims found on their sources, sources authentic, checklist clear |
| **NEEDS_REVISION** | Figures not found on their source, unsourced figures, unattributed benchmarks, >20% of sources unreadable, fact-check doubts, or a weak checklist |
| **FAIL** | Unusable text, possible fabricated citations, or a figure contradicted by both its source and the fact check |

**Publishing:**
- Only PASS may go live. With `REQUIRE_EDITOR_APPROVAL=true` (the default), even a PASS waits as a
  DRAFT until an editor clicks **Approve & publish** in admin. A campaign slot is kept as the proposed
  time.
- An ADMIN may publish a non-PASS article only with a written override note. The override is kept in
  the review history (`ArticleReview`).
- The status of an existing article is never changed without the owner's authorisation.

**Benchmarks:**
- Never write "Nx faster", "% less latency" or "req/s" without saying who measured it (independent,
  vendor or academic) and on what hardware, versions and workload, with a link.
- Without that context, drop the number or describe the result qualitatively.

### Mandatory pre-publication article checklist

**Gate** items are enforced by the pipeline (`ai/quality.ts`, `publishScheduled.job.ts`,
`npm run quality:content`). **Editor** items are checked by the generator's editorial reviewer (an AI
checklist score; any score below 3/5 holds the article as a draft) and by a human for hand-written
or hand-fixed posts.

| # | Requirement | Enforced by |
|---|---|---|
| 1 | Correct search intent: answers what someone searching the title wants | Editor (`searchIntent` ≥ 3/5) |
| 2 | Original editorial value; no generic summary | Editor (`originality` ≥ 3/5) |
| 3 | Accurate facts; nothing invented | Gate (research fact sheet + fabricated-citation check) + Editor (`accuracy` ≥ 3/5, ≤ 2 unsupported claims) |
| 4 | Reliable references; every figure links its source **in the same paragraph** | Gate (0 unsourced-figure paragraphs) |
| 5 | Clear 40–60 word direct-answer introduction | Gate (intro present) + prompt |
| 6 | Logical heading structure: no H1 in the body; H2/H3 nested | Gate (planned sections present) + renderer |
| 7 | Detailed, useful explanations; no empty or cut-off sections | Gate (completeness check) |
| 8 | Relevant practical example: a command, code, worked example, checklist or "when not to use" | Prompt + Editor (`practicalValue` ≥ 3/5) |
| 9 | Proper conclusion or recommendation | Prompt + Editor |
| 10 | FAQs only when useful (0–3), never restating the body | Prompt + Editor |
| 11 | Relevant internal links, all pointing to existing posts | Gate (`keepKnownInternalLinks`) + `quality:content` |
| 12 | At least 2 external references and a `## Sources` section | Gate |
| 13 | Unique title (≤ 60 chars) and meta description (140–160 chars, no URLs) | SEO prompt + `quality:content` + `quality:check` |
| 14 | Correct canonical URL | Frontend (`buildPostMetadata`) + `quality:check` |
| 15 | Appropriate image alt text | Cover alt from the image source + `quality:check` |
| 16 | No fabricated claims or first-person testing | Gate (invented-experience patterns) |
| 17 | No filler and no repeated AI paragraphs | Editor (`readability` ≥ 3/5) |
| 18 | Product guides: research-based note, India config, approximate INR price with date and source, where sold | Prompt + `quality:content` |

**An article that fails a Gate item is never auto-published.** Hard failures fail the job. Everything
else is saved as a DRAFT with its review. Fix the draft, click **Re-run review**, and approve it once it
is PASS.

## 3. Change process (every code or content change)

1. **Identify** which quality dimensions (§4) the change touches.
2. **Run the checks:**
   - backend: `npm run quality` (typecheck, lint, tests);
   - frontend: `npm run quality` (typecheck, lint, build);
   - then `npm run quality:check` against a local `next start` or production after deploy;
   - after a content change, also run `npm run quality:content` in the backend.
3. **Compare** with the latest entry in `quality/score-history.md` and `quality/lighthouse-baseline.json`.
4. **Reject or fix** anything that lowers a dimension. If a business need requires a trade-off, explain
   the impact and get the owner's approval first; never weaken a standard silently.
5. **Verify** layout for any UI change: `npm run quality:responsive` (390px and 768px, 8 pages) plus a look at the screenshots in light and dark mode.
6. **Record** significant changes in `docs/claude-session-history.md`, and record a re-audit in
   `quality/score-history.md` (§4).

## 4. Quality score (100 points)

**How it works:**
- **Same method every time.** Run the inputs below, then `node scripts/quality-score.mjs`, which
  prints the table and the total.
- **Unverified scores zero.** A criterion that wasn't checked in this audit scores **0** and is listed
  as *unverified*. No credit for features that don't exist.
- **Not an AdSense prediction.** The score measures the site's technical and editorial quality. It is
  not Google's AdSense decision, and nothing here guarantees approval or rankings.

**Inputs:**
- `quality:check` JSON from the production crawl (`node scripts/quality-check.mjs --external --json=…`);
- Lighthouse summary JSON (`node scripts/lighthouse.mjs`: 6 pages, mobile and desktop, best of 2 runs per page to damp network noise);
- `quality:content` JSON (backend, read-only on the production database);
- `quality:responsive` JSON (`node scripts/responsive-check.mjs <baseUrl> --json=…`);
- `quality/manual-checks.json` (dated, with who or what verified each item).

### Content quality and originality: 25

| ID | Criterion | Points | Source |
|---|---|---|---|
| C1 | Live posts passing the gate (no hard failures, no unsourced figures) | 8 × pass rate | content |
| C2 | Live posts with ≥ 2 external sources and a Sources section | 4 × rate | content |
| C3 | Live posts with ≥ 1 internal link to another post | 3 × rate | content |
| C4 | Broken (404/410) external source links: 0 → 3, 1–2 → 2, 3–5 → 1, more → 0 | 3 | crawl `--external` |
| C5 | Product guides meet item 18 of the checklist | 3 × rate | content |
| C6 | Editorial spot-check of 3 random posts against §2 (practical value, no repetition, intent): all pass → 4, 2 pass → 2 | 4 | manual |

### SEO and technical SEO: 20

| ID | Criterion | Points | Source |
|---|---|---|---|
| S1 | Crawl errors: 0 → 6, 1–3 → 3, more → 0 | 6 | crawl |
| S2 | Lighthouse SEO average: ≥ 98 → 4, ≥ 95 → 3, ≥ 90 → 2 | 4 | Lighthouse |
| S3 | Indexable pages missing from the sitemap: 0 → 3, 1–3 → 1 | 3 | crawl |
| S4 | Heading-order warnings: 0 → 2, 1–5 → 1 | 2 | crawl |
| S5 | No duplicate post titles in the database | 2 | content |
| S6 | Search Console: sitemap processed with no errors | 3 | manual |

### UX and design: 15

| ID | Criterion | Points | Source |
|---|---|---|---|
| U1 | Phone (390px) and tablet (768px): `quality:responsive` passes (3) and a screenshot review finds no clipped or cramped content (2) | 5 | responsive check + manual |
| U2 | Homepage shows each article once (hero, Latest, Popular, category rows) | 3 | crawl (homepage) |
| U3 | No navigation or filter link leads to an empty listing | 2 | crawl |
| U4 | Search works without JavaScript (server-rendered results) | 2 | crawl |
| U5 | Visual consistency in light and dark mode: fonts, buttons, colours, spacing | 3 | manual |

### AdSense and policy readiness: 15

| ID | Criterion | Points | Source |
|---|---|---|---|
| A1 | About, Contact, Privacy, Terms and Disclaimer all return 200 and are linked in the footer | 3 | crawl |
| A2 | Legal pages match actual practice (ads, analytics, affiliate tags, contact data) | 4 | manual |
| A3 | No empty ad boxes or placeholder ad units | 2 | crawl |
| A4 | Live posts passing the gate: ≥ 20 → 3, ≥ 15 → 2, ≥ 10 → 1 | 3 | content |
| A5 | Thin, filtered and retired pages are noindex or redirected; no sitemap URL is noindex | 3 | crawl |

### Performance: 10

| ID | Criterion | Points | Source |
|---|---|---|---|
| P1 | Lighthouse mobile performance median: ≥ 90 → 5, ≥ 80 → 3, ≥ 70 → 1 | 5 | Lighthouse |
| P2 | Mobile LCP median ≤ 2.5 s → 2 (≤ 4 s → 1), and CLS ≤ 0.1 on every page → 1 | 3 | Lighthouse |
| P3 | Lighthouse desktop performance median: ≥ 95 → 2, ≥ 85 → 1 | 2 | Lighthouse |

### Trust and transparency: 10

| ID | Criterion | Points | Source |
|---|---|---|---|
| T1 | Real, named author with role on every live post; no placeholder authors | 3 | content |
| T2 | AI assistance disclosed on About; product guides say they are research-based | 2 | crawl + content |
| T3 | Contact form delivers a real message (tested) and a contact email is listed | 2 | manual |
| T4 | Articles expose published and updated dates (page and JSON-LD) | 2 | crawl |
| T5 | HTTPS with HSTS | 1 | crawl |

### Accessibility: 5

| ID | Criterion | Points | Source |
|---|---|---|---|
| X1 | Lighthouse accessibility median: ≥ 98 → 3, ≥ 95 → 2, ≥ 90 → 1 | 3 | Lighthouse |
| X2 | No `<img>` without alt, `lang` set, form inputs labelled | 2 | crawl + Lighthouse |

### Recording results
- **Where:** each audit appends a row to `quality/score-history.md`: date, commit, each category,
  the total, and the change from the previous row. The full breakdown goes to `quality/audits/<date>.md`.
- **Regressions:** any drop is listed by criterion with its cause and a plan, even when the total went up.
- **Score out of 10:** the total divided by 10. The target is 9+, but a real 8.4 beats a manipulated 9.1.

## 5. Automated checks

| Check | Command | Runs |
|---|---|---|
| Typecheck, lint, tests (backend) | `npm run quality` | CI on every push or PR (`.github/workflows/quality.yml`) |
| Typecheck, lint, build (frontend) | `npm run quality` | CI on every push or PR |
| Site crawl: links, titles, descriptions, canonicals, JSON-LD, alt text, h1, sitemap, robots | `npm run quality:check [-- <baseUrl>]` | after each deploy (`deploy.sh`) and on demand |
| Content audit: gate on all live posts, sources, internal links, product guides, authors, duplicate titles | `npm run quality:content` (backend) | after content changes and on demand |
| Lighthouse (performance, accessibility, best practices, SEO), compared with the baseline | `npm run quality:lighthouse` | on demand and before or after UI changes |
| Responsive layout: no sideways scrolling or overflowing elements at 390px and 768px on 8 key pages (installed Chrome, no dependencies) | `npm run quality:responsive [-- <baseUrl>]` | before and after every UI change |
| Claim-by-claim source check over all posts (figures vs cited pages, unattributed benchmarks) | `npm run quality:content -- --claims [--drafts]` (backend) | after content changes and on demand |
| Editorial review (claim check, fact-check pass, checklist → PASS / NEEDS_REVISION / FAIL) | free checks at generation; full review via admin **Run review** (or `AUTO_REVIEW=true`) | before approving any AI article; after every edit |
| Post-publication re-check (5 live articles per run, most-read first; no API cost) | `recheck-published` job: Admin → Scheduler → run now | manually, at least weekly |

**Not automated:** pixel-level visual regression testing would need a screenshot-diff suite
(Playwright), which is heavier than this site needs. `quality:responsive --shots=<dir>` saves
full-page screenshots, so a person can look over UI changes at 390px and 768px.

## 6. Design baseline (keep consistent)

- **Fonts:**
  - **Playfair Display** (`font-serif`): site headings, cards, logo.
  - **Source Serif 4** (`font-reading`): article and legal-page text and headings.
  - **Inter**: UI text and small labels.
  - **JetBrains Mono**: code.
  - No new font families.
- **Colours:** only the `var(--color-*)` tokens in `src/styles/globals.css`, so light and dark mode
  both work. Text contrast at least 4.5:1.
- **Layout:** article column at most 720px until the side rails appear (≥ 1024px). Wide tables
  scroll inside their own box. Cards use the shared `PostCard`.
- **Pages:** no empty sections, and no fake ad placeholders. An ad slot renders only when AdSense
  is configured.
- **Motion:** only subtle hover transitions; no decorative animation.

## 7. Post-publication accuracy policy

Our responsibility doesn't end at publication.

1. **Re-check regularly.** The `recheck-published` job (manual: Admin → Scheduler → run now, no API
   cost) checks 5 live articles per run: those checked longest ago first, ties going to the most-read. It looks for dead references, figures no longer on
   their cited page, unsourced figures and unattributed benchmarks. Problems set the article to
   NEEDS_REVISION and put it in the admin "Needs revision" list. Nothing is unpublished or edited
   automatically.
2. **Check documentation, statistics, specs and references** during each review. Prioritise
   high-traffic articles.
3. **Correct factual mistakes promptly.** A known misleading claim must never stay on a page, and
   especially not on a monetized one.
4. **Keep "Updated" honest.** The modified date changes only with a substantive content change.
   Reviews and re-checks write their status without touching `updatedAt`.
5. **Keep the record.** Corrections, re-checks and editor decisions are stored in `ArticleReview`:
   reasons, claim verdicts, sources and notes.
6. **Serious issues** (a FAIL, misleading or harmful content, or a policy problem) get immediate human
   review. A FAIL page shows no ads until it is corrected.
7. **Never fabricate** testing, research or author experience.
8. **Policy compliance:** every page that shows ads must comply with Google Publisher Policies. Review
   the AdSense Policy Center regularly, and watch traffic for invalid clicks or bots.

The aim is accuracy and reader trust for the whole life of an article. Occasional corrections are
normal; repeated misleading content, ignored policy problems or invalid traffic are the real risks.
