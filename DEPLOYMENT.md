# Deployment

Production runs on a single **Oracle Cloud Always Free** VM. It hosts this API, the BullMQ
worker and the Next.js frontend (`ai-blogging-frontend`, see its `DEPLOYMENT.md`).

| | |
|---|---|
| API | https://api.techsahi.com |
| Site | https://techsahi.com |
| VM | `blog-backend`: VM.Standard.A1.Flex (ARM), 2 OCPU / 12 GB, Ubuntu 24.04, region `ap-mumbai-1` |
| Public IP | `80.225.238.85` (ephemeral; reserve it before pointing a real domain at it) |
| Database / Redis | Neon Postgres and Upstash Redis (external; same `DATABASE_URL` / `REDIS_URL` as local) |

The domain `techsahi.com` is registered at Hostinger. Its DNS has `A @` and `A api` pointing at the VM, and `CNAME www` pointing at the bare domain.
`www.techsahi.com` and the old address `80-225-238-85.sslip.io` (plus `api.` of it) 301-redirect to `techsahi.com`.

## Architecture

```
Internet ─▶ Nginx :443 (Let's Encrypt cert for both names)
              ├─ api.techsahi.com ─▶ pm2 "api"    node dist/server.js        127.0.0.1:4000
              └─ techsahi.com     ─▶ pm2 "web"    next start (frontend)      127.0.0.1:3000
                                                pm2 "worker" node dist/queues/worker.js  (no port)
         Nginx :80 ─▶ ACME challenges + redirect to HTTPS
```

- **Code:** `/home/ubuntu/apps/ai-blogging-backend`, a clone of `master`. Production `.env` is in the same directory, mode 600.
- **pm2:** starts on boot (`pm2-ubuntu.service`). Logs are in `~/.pm2/logs`, rotated by `pm2-logrotate`.
- **Firewall:** the Oracle security list allows TCP 22/80/443. The VM's own iptables also allows 80/443 (Oracle's Ubuntu image blocks everything else).

## Deploy tooling (outside this repo)

The deploy scripts live in **`~/Desktop/Blog/oracle-deploy/`** next to the two repos, not in git,
because they hold Oracle account IDs:

| File | What it does |
|---|---|
| `server/deploy.sh` | Run on the Mac. Builds the production env files, uploads them over SSH, runs `remote-setup.sh` |
| `server/remote-setup.sh` | Runs on the VM. Idempotent (see below) |
| `server/ecosystem.config.cjs` | pm2 apps: `api`, `worker`, `web` |
| `server/nginx-http.conf`, `server/nginx-https.conf` | Nginx site templates |
| `README.md` | Full runbook: VM creation, network, troubleshooting |

`remote-setup.sh` does the following:
- **First run only:** installs Node 22 (signed NodeSource apt repo), Nginx, git, certbot, and pm2 with logrotate. Opens 80/443 in iptables.
- **Every run:**
  - `git reset --hard origin/master`
  - `npm ci && npm run build`
  - `pm2 startOrReload`
  - renders the Nginx config and gets or expands the certificate when needed
  - health check

SSH access: `ssh -i ~/.ssh/oracle_blog ubuntu@80.225.238.85`. The private key exists only on the
maintainer's Mac and must never be committed.

## Deploying a change

1. Merge your branch into `master` and push it. **The server always builds `origin/master`.**
2. If the Prisma schema changed, apply it **before** deploying (see [Database changes](#database-changes)).
3. Deploy:

   ```bash
   cd ~/Desktop/Blog/oracle-deploy
   ./server/deploy.sh backend              # API + worker; also re-uploads .env
   ./server/deploy.sh backend --keep-env   # code only; leaves the server's .env alone
   ./server/deploy.sh                      # backend + frontend
   ```
4. Verify:

   ```bash
   curl https://api.techsahi.com/health   # {"status":"ok","checks":{"database":"ok","redis":"ok"}}
   ```

The worker is restarted with `kill_timeout: 30s`, so in-flight AI jobs can finish first.

## Environment variables

`deploy.sh` builds the server's `.env` from **your local `.env`** and replaces these keys:

| Key | Production value |
|---|---|
| `NODE_ENV` | `production` |
| `HOST` | `127.0.0.1` (API reachable only via Nginx) |
| `API_URL` | `https://api.techsahi.com` |
| `FRONTEND_URL` | `https://techsahi.com` |
| `ALLOWED_ORIGINS` | `https://techsahi.com` |
| `COOKIE_DOMAIN` | `techsahi.com` |

Everything else comes from the local `.env`, including `DATABASE_URL`, `REDIS_URL`, the API keys,
`ADMIN_EMAILS` and `REVALIDATE_SECRET`, and is copied as-is. Values are never printed.

- **To change a secret:** edit the local `.env`, then run `./server/deploy.sh backend`.
- **To change an override:** edit `BACKEND_OVERRIDES` in `deploy.sh`.
- `REVALIDATE_SECRET` **must equal** the frontend's. Otherwise ISR revalidation and the SSR rate-limit bypass fail.
- **Never commit `.env`.** This repo is public.

## Database changes

There are no migration files yet. The schema is applied with `prisma db push`. The Neon database in
the local `.env` **is production**, so:

```bash
npx prisma db push      # from the Mac, before deploying code that needs the new schema
```

- **Additive changes are safe:** new nullable columns, new enum values, new tables.
- **Destructive changes need extra care:** drops, renames, type changes. Back up first (create a Neon branch) and think about running code.
- **Before the first real migration:** create a baseline migration (`prisma migrate diff` from empty to the schema, then `prisma migrate resolve --applied`). After that, use `prisma migrate deploy`.

## Operations

```bash
ssh -i ~/.ssh/oracle_blog ubuntu@80.225.238.85

pm2 status                      # api, worker, web, pm2-logrotate
pm2 logs api                    # or: worker / web  (add --lines 200)
pm2 restart api worker
curl localhost:4000/health      # readiness (DB + Redis)
curl localhost:4000/health/live # liveness
sudo systemctl status nginx
sudo certbot certificates       # expiry; renewal is automatic (certbot.timer)
```

**Only one worker may run.** The VM's worker consumes the BullMQ queues, so don't also run
`npm run worker` locally against the same Redis. Two workers would split jobs, and local runs get
killed under memory pressure.

### Rollback

```bash
ssh -i ~/.ssh/oracle_blog ubuntu@80.225.238.85
cd ~/apps/ai-blogging-backend
git log --oneline -10                 # pick the last good commit
git checkout <sha>
npm ci && npm run build
pm2 reload api worker
```

The next `deploy.sh` returns to `origin/master`, so revert the bad commit on `master` too.

## Troubleshooting

| Symptom | Check |
|---|---|
| 502 Bad Gateway | `pm2 status` / `pm2 logs api`. The app crashed or is still starting. Env validation errors appear at the top of the log |
| `/health` shows database or redis not ok | Neon or Upstash credentials, or the service is down. `pm2 logs api` |
| AI posts / scheduled posts not happening | `pm2 logs worker`. The worker must be online. Check the Anthropic key and credits |
| CORS errors in the browser | `ALLOWED_ORIGINS` / `FRONTEND_URL` must equal the site origin exactly (scheme, no trailing slash) |
| Frontend doesn't update after publishing | `REVALIDATE_SECRET` mismatch. Look for `revalidation request failed` in the worker or api logs |
| SSH / HTTPS "connection refused" | Oracle security list and VCN internet gateway route, then `sudo iptables -L INPUT` on the VM |
| Certificate expired | `sudo certbot renew` and check `systemctl list-timers certbot.timer` |

## Rebuilding from scratch

If the VM is lost:
1. Create an A1.Flex Ubuntu 24.04 instance in a public subnet. The VCN needs an internet gateway and a `0.0.0.0/0` route, and the security list must allow 22/80/443.
2. Update the IP in `deploy.sh` (`HOST`, `DOMAIN`) and the Nginx templates.
3. Run `./server/deploy.sh`.
4. Update the Google OAuth origins and redirect URI (see the frontend's `DEPLOYMENT.md`).

`oracle-deploy/README.md` has the full runbook, including the A1 capacity retry tool.

> The `Dockerfile`, `render.yaml` and `railway.json` in this repo are alternative deployment
> targets. They are not what production uses.

## Local AI (₹0 per article): Ollama on the VM

### Hardware and models
- **Hardware:** `VM.Standard.A1.Flex`, 2 OCPU (Neoverse-N1, aarch64) and 12 GB RAM, no GPU. This is the
  Always Free maximum: 1,500 OCPU-h and 9,000 GB-h per month. Do **not** resize; it would cost money.
- **Engine:** Ollama 0.40.23 (official ARM64 build), a systemd service bound to `127.0.0.1:11434`, never
  public. Drop-in `/etc/systemd/system/ollama.service.d/techsahi.conf` sets `NUM_PARALLEL=1`,
  `MAX_LOADED_MODELS=1`, `KEEP_ALIVE=5m`, `Nice=10` and `CPUWeight=50`.
- **Models** (Apache-2.0, free weights, offline):

  | Role | Tag | Disk | RAM loaded | Measured on this VM |
  |---|---|---|---|---|
  | Writer | `qwen3.5:9b` (Q4_K_M) | 6.6 GB | ~6.9 GB | prompt 8.9 tok/s, output 2.5 tok/s |
  | Extraction and fact-check | `qwen3.5:4b` (Q4_K_M) | 3.3 GB | — | prompt 16.3 tok/s, output 4.65 tok/s |

  Site response stayed at 4–12 ms during generation, and about 4 GB of RAM stays free with the 9B loaded.
- **Expected run:** about 60–90 minutes per article, one a day.

### Hybrid writing (Dec 17)
- **Free (local model):** research, fact extraction, the fact-check pass and the editorial checklist.
- **Paid:** only the article text (outline, sections, FAQ, SEO), written by **Claude Haiku 4.5**
  (`WRITER_PROVIDER=anthropic`, `DEFAULT_AI_MODEL`). Claude runs only after research passes.
- **If the API balance is empty:** the run stops (no retry, no silent switch to the local writer) and
  emails the editor.
- **Volume:** `DAILY_ARTICLES=2` drafts per night (allowed 1–5). Each draft still has to pass research
  and review. Failed topics are skipped for the next one (up to 4 extra). No new article starts after 4 hours,
  and two topics with the same search intent are never written on the same day. You get one summary email.
- **Nightly audit (free, local):** at 05:00 IST, `recheck-published` runs the full review on 3 live articles:
  - every figure is checked against its cited page;
  - a fact check runs against excerpts from those pages (or against the stored research);
  - the editorial checklist runs.

  The audit picks the articles checked longest ago, most-read first. Problems set NEEDS_REVISION and trigger
  an email; nothing is unpublished, and the "Updated" date doesn't change.
- **Writer:** set `WRITER_PROVIDER=` (empty) to go back to fully local writing.

### Settings
Production overrides in `../oracle-deploy/server/deploy.sh`:
- `DEFAULT_AI_PROVIDER=local`, `LOCAL_AI_MODEL`, `LOCAL_AI_HELPER_MODEL`;
- `AUTO_REVIEW=true` (free with the local model);
- `DAILY_LOCAL_ARTICLE=true`, `WORKER_CONCURRENCY=1`.

### How it runs
- **Daily job** (`daily-local-article`, 01:30 IST, one attempt):
  1. Read free official feeds (`ai/research.local.ts` `FEEDS`).
  2. Rank stories covered by 2 or more independent sites and skip anything TechSahi already has. Each
     candidate is recorded in the `ResearchTopic` table.
  3. Fetch the source pages and extract facts with quotes. A quote counts only if it appears in the page
     text we downloaded.
  4. Write, review, and save a **DRAFT**.
  5. Email tejasvi.fast@gmail.com.
- **Run now:** Admin → Scheduler → "daily-local-article", or `POST /admin/scheduler/maintenance/daily-local-article/run`.

### Cost guards
- The local provider never falls back to a paid API.
- Scheduled and campaign jobs are forced to `local`.
- The Anthropic key stays only for a manual admin choice.

### Operations
- **Change model:** `ollama pull <tag>` on the VM, set `LOCAL_AI_MODEL` (and the helper) in `deploy.sh`,
  then `./deploy.sh backend`. Check that the license allows commercial use first.
- **Stop:**
  - automation: set `DAILY_LOCAL_ARTICLE=false` and deploy;
  - the model server: `sudo systemctl disable --now ollama`.
- **Restore:** backups are in `~/backups/2026-12-17` on the VM (env files, pm2 dump, nginx and systemd).
  Removing Ollama means `sudo systemctl disable --now ollama`, then deleting `/usr/local/bin/ollama`,
  `/usr/local/lib/ollama` and `/usr/share/ollama`.
