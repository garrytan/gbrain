# Maintenance Guide

Operational tasks, troubleshooting, and ongoing maintenance. For initial setup, see `README.md`.

## Deployment (Fly.io)

### Deploy
```bash
bin/deploy-staging            # Deploy to staging (garryslist.dev)
bin/deploy-prod               # Deploy to production with confirmation (garryslist.org)
fly deploy                    # Deploy prod directly (no confirmation)
fly status                    # Check app status
fly logs                      # Tail logs (web + worker)
```

### Staging access (admin-only)

Staging is gated to `User#admin?` — anonymous visitors get bounced to login, non-admins get 403, admins pass. There is no shared password.

**Humans:** sign in at `https://garryslist.dev/sessions/new` with your admin account (Google OAuth or magic-link).

**Headless agents (Playwright, gstack, /browse, curl):** mint a 30-min token on the Fly machine and emit a self-contained login URL:

```bash
bin/gl staging-url                       # → https://garryslist.dev/agents/login?token=...&return_to=/admin
bin/gl staging-url /admin/posts          # custom return_to
bin/gl staging-url /admin you@email.com  # explicit admin email
```

Navigate to the URL — the redeem sets a normal admin session cookie and 303s onward. Token expires in 30 minutes; just re-mint. See [docs/OUTLETS.md#gate-strategies](docs/OUTLETS.md#gate-strategies) for the full gate model.

### Docker Build Architecture

> **Full details:** See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#docker-build-architecture) — stage diagram, cache mounts, deploy times, debugging slow deploys.

Quick ref: `bin/docker-build-test` (local build), `fly deploy --no-cache` (force rebuild)

### Database
```bash
fly postgres connect -a garryslist-db   # Connect to Postgres (psql)
fly ssh console -C "bin/rails db:migrate"  # Run migrations
fly ssh console -C "bin/rails console"     # Rails console
```

### Secrets
```bash
fly secrets list              # List all secrets
fly secrets set KEY=value     # Set a secret
```

Required secrets:
- `RAILS_MASTER_KEY` - From `config/master.key`
- `DATABASE_URL` - Auto-set by `fly postgres attach`
- `CLOUDFRONT_HOST` - Optional, e.g. `d1234abcd.cloudfront.net`

### Secret rotation (`secret_key_base`)

To rotate `secret_key_base` without invalidating outstanding magic links,
unsubscribe tokens, RSVP/waitlist tokens, draft_review tokens, signed
GlobalIDs, ActiveStorage signed URLs, etc.:

1. Add the current `secret_key_base` to the vault under `previous_secret_key_base`.
2. Rotate `secret_key_base` to a new value in the same vault.
3. Deploy. `config/initializers/message_verifier_rotation.rb` will accept
   tokens signed under either key.
4. **Remove `previous_secret_key_base` after the rotation window closes**
   (default: 2 weeks). Open vault, delete the key, redeploy.

Cookies/sessions are NOT rotated by this hook — all logged-in users will be
forced to re-login at deploy time. This is intentional for security on
rotation events.

Last rotation: 2026-05-05 (PR #971). Remove `previous_secret_key_base` from
prod + staging vaults after **2026-05-19**.

## Staging Environment

> **Full setup guide:** See [docs/ENVIRONMENT_SETUP.md](docs/ENVIRONMENT_SETUP.md) — one-time setup, troubleshooting, recreating Postgres, OAuth, DNS, external services.

Quick ref: `bin/deploy-staging`, `fly logs --app garryslist-staging`, `fly ssh console --app garryslist-staging`

### Scaling
```bash
fly scale show                # Current scale
fly scale count web=2         # Scale web processes
fly scale vm performance-2x --process-group worker  # Upgrade worker VM
```

### Worker Concurrency

SolidQueue workers are configured in `config/queue.yml`. Each worker VM runs **two worker
groups** sharing one queue DB connection pool. Getting the pool math wrong crashes workers
at boot with a clear error from SolidQueue itself.

```
┌─────────────────────────────────────────────────────────────┐
│              QUEUE DB POOL = 15 (prod & staging)             │
│   Set via QUEUE_DB_POOL in fly.toml / fly.staging.toml       │
│                                                             │
│   ┌─────────────────────┐  ┌──────────────────────────────┐ │
│   │  realtime worker    │  │     wildcard worker          │ │
│   │  queues: realtime,  │  │  queues: "*"                 │ │
│   │   user_time_sens... │  │  threads: 10                 │ │
│   │  threads: 5         │  │  (all other jobs, priority-  │ │
│   │                     │  │   sorted)                    │ │
│   └─────────────────────┘  └──────────────────────────────┘ │
│                                                             │
│   Total threads per VM: 5 + 10 = 15                         │
│   SolidQueue requires pool >= threads + 2 (= 17 min)        │
│   Actual pool = 15: SolidQueue will crash at boot.          │
│   Wait — that doesn't add up. See note below.               │
└─────────────────────────────────────────────────────────────┘
```

**Pool headroom note:** We run pool=15 with 15 total threads because SolidQueue's
`threads + 2` check is per-worker, not summed — so the constraint is satisfied
(10 + 2 = 12 ≤ 15). If you bump wildcard threads past 13, bump `QUEUE_DB_POOL` too.

**Where each value lives:**
- Thread counts: hardcoded in `config/queue.yml` (production + staging sections)
- Queue DB pool: `QUEUE_DB_POOL` env var in `fly.toml` / `fly.staging.toml` worker process line
- No env-var concurrency knobs anymore — `LOW_CONCURRENCY` / `WILDCARD_CONCURRENCY` /
  `JOB_CONCURRENCY` were removed. Change threads in `queue.yml` and deploy.

**Queue priorities:** jobs route to `realtime` (magic links, chat, scheduled publishing)
or the wildcard pool (everything else, priority-sorted via `index_solid_queue_poll_all`).
Priority constants: `app/jobs/priority.rb`.

**Changing concurrency safely:**
1. Edit `threads:` in `config/queue.yml` (production or staging section)
2. Verify new threads + 2 ≤ `QUEUE_DB_POOL` in the matching `fly*.toml`
3. Check PgBouncer budget: per-VM budget × VM count. Current prod: 45 × 4 worker VMs = 180 / 500
4. Deploy. SolidQueue logs pool/thread counts at boot; it also raises with a clear error
   if pool is too small (e.g. "Solid Queue requires at least N database connections…")

**Incident history:**
- **2026-04-04** — `LOW_CONCURRENCY=20` in prod exceeded pool. Workers crash-looped. Fix
  was to lower concurrency; this PR-era cleanup removed the env-var indirection entirely
  so the config lives in one file (`queue.yml`).
- **2026-04-14** — Staging `QUEUE_DB_POOL=10` < `threads + 2 = 12` crash-looped staging
  workers. Fixed by bumping to 15. SolidQueue's own boot-time validation is what flagged
  it — no application-level pool check needed.

### Long-Running Tasks

**WARNING:** `fly ssh console` drops connections on long tasks (deploys kill machines, proxy timeouts). Don't use it for tasks that take more than a few minutes.

**Option 1: One-off machine** (recommended for batch jobs)
```bash
fly machine run . -c "bin/rails rag:sync" --vm-size shared-cpu-2x
```

**Option 2: tmux inside the machine**
```bash
fly ssh console
tmux new -s mytask
bin/rails rag:sync
# Ctrl+B, D to detach
# Reconnect later: fly ssh console, then tmux attach -t mytask
```

**Option 3: Background with nohup**
```bash
fly ssh console -C "nohup bin/rails rag:sync > /tmp/rag.log 2>&1 &"
fly ssh console -C "tail -100 /tmp/rag.log"  # check progress
```

## Cron Jobs (Solid Queue)

Recurring tasks are defined in `config/recurring.yml` and managed by Solid Queue.

| Job | Schedule | Description |
|-----|----------|-------------|
| `XSyncAllJob` | Every hour at :00 | Sync all active X accounts |
| `BlocklistSyncJob` | Daily at 5am | Incremental block list sync from X API |
| `NewsCrawlJob` | Every 6 hours at :30 | Crawl news publication RSS feeds |
| `ReadingChannelSyncService` | Daily at 2am | Sync reading behavior into channel preferences |
| `DigestGenerationJob` | Saturday 9pm | Generate weekly email digest |
| `IpBlockReportJob` | Daily at 8am PT (16:00 UTC) | Daily IP block report email to admins |
| `SolidQueue::Job.clear_finished_in_batches` | Every hour at :12 | Clean up completed jobs |
| `GovMeetingSyncJob` | Daily at 7am PT | Import meetings from Granicus, discover documents, extract stories + civic alerts |

### Government Meeting Tasks

```bash
rake gov:offices                          # List offices with meeting ingestion configured
rake gov:list[sf-board-of-supervisors]    # List recent meetings from Granicus
rake gov:import[sf-board-of-supervisors,5] # Import last N meetings (creates Meeting records only)
rake gov:import_all[5]                    # Import last N meetings for ALL configured offices
rake gov:ingest[sf-board-of-supervisors]  # Ingest agenda + minutes + transcript for most recent meeting
rake gov:discover[sf-board-of-supervisors] # Discover agenda/minutes URLs via web search
rake gov:extract[sf-board-of-supervisors] # Extract stories from most recent meeting transcript
rake gov:extract_meeting[slug,clip_id]    # Extract stories from a specific meeting by clip_id
rake gov:alerts[sf-board-of-supervisors]  # Extract civic alerts from upcoming meeting agenda
rake gov:status[sf-board-of-supervisors]  # Show meeting ingestion status for an office
rake gov:backfill_all                     # Discover + ingest + extract stories for ALL adjourned meetings across all offices
```

### Queue Monitoring

```bash
bin/rails queue:status         # One-time status check
bin/rails queue:watch          # Live dashboard (refreshes every 3s)
bin/rails queue:workers        # Check if workers are alive
bin/rails queue:doing          # What workers are doing (ps + DB queries)
bin/rails queue:failures       # Detailed failure info
bin/rails queue:retry_failed   # Retry all failed jobs
bin/rails queue:clear_failed   # Clear failed jobs without retrying
```

### Timeouts & Thresholds

| Timeout | Value | Purpose |
|---------|-------|---------|
| ProcessJob OVERALL_TIMEOUT | 15 minutes | Max time for a single ProcessJob |
| PostReingestJob TIMEOUT | 15 minutes | Max time for reingest |
| System monitoring threshold | 16 minutes | When to consider workers dead |

**Key insight:** Jobs can legitimately run for 15 minutes. System monitoring uses 16 minutes (15 min + 1 min buffer) as the "something is wrong" threshold.

- `queue:workers` uses 11-minute threshold to detect dead workers
- Workers with no heartbeat in 11+ minutes are flagged as dead
- Claimed jobs running less than 10 minutes are normal

### Stuck/Dead Worker Recovery

```bash
# Check claimed jobs (being processed)
bin/rails runner "SolidQueue::ClaimedExecution.includes(:job).each { |c| puts c.job.class_name }"

# Release stuck claimed jobs (only if >16 min old)
bin/rails runner "SolidQueue::ClaimedExecution.where('created_at < ?', 16.minutes.ago).find_each { |c| c.job.prepare_for_execution; c.destroy }"

# Clear dead worker registrations (16+ min stale heartbeat)
bin/rails runner "SolidQueue::Process.where('last_heartbeat_at < ?', 16.minutes.ago).destroy_all"
```

### ProcessJob Telemetry

```bash
# Find what an XPost is doing
bin/rails runner "xp = XPost.find(ID); puts xp.processing_step; puts ProcessingRun.where(x_post: xp).last&.status"

# See outcomes for a specific run
bin/rails runner "ProcessingRun.find(ID).outcomes.each { |o| puts \"#{o.operation_type}: #{o.outcome} (#{o.duration_ms}ms)\" }"

# Recent errors across all runs
bin/rails runner "ProcessingOutcome.where(outcome: 'api_error').order(created_at: :desc).limit(10).each { |o| puts o.error_message }"

# IngestLog timeline for an XPost
bin/rails runner "IngestLog.where(x_post_id: ID).order(:created_at).each { |l| puts \"[#{l.level}] #{l.step}: #{l.message}\" }"
```

### Research Telemetry (PostReingestJob)

```bash
# See tool call progress during Phase 1 research
bin/rails runner "run = ProcessingRun.last; puts run.current_step_detail"
# Output: {"tool_call_count"=>5, "last_tool"=>"search_knowledge", "last_tool_at"=>"2026-02-02T10:30:00Z"}

# Phase timing
bin/rails runner "run = ProcessingRun.last; puts \"Phase 1: #{run.phase_1_duration}s, Phase 2: #{run.phase_2_duration}s\""

# Full research prompt/response
bin/rails runner "run = ProcessingRun.last; puts run.research_prompt.truncate(500)"
```

### Telemetry Rake Tasks

```bash
rake telemetry:verify   # Check if all posts have ProcessingRuns
rake telemetry:backfill # Create ProcessingRuns from existing Post data
rake telemetry:stats    # Show ProcessingRun statistics
```

**Admin UI:** `/admin/processing_runs` — visual dashboard for job runs and outcomes.

### GeoIP Rake Tasks

```bash
rake geoip:download           # Download MaxMind GeoLite2-City database (requires license key in credentials)
rake geoip:backfill_sessions   # Backfill GeoIP lat/lng/city/country on existing sessions
```

### Sentry Daily Loop

1. `rake sentry:issues` — check for unresolved errors
2. Read stack trace, understand root cause
3. Fix the code
4. Re-run affected job (idempotent)
5. Verify fix in Sentry
6. `rake sentry:resolve[ID]`

### X Sync Pipeline

The hourly sync triggers a full content pipeline:

```
XSyncAllJob (hourly)
    ↓
XIngestionJob (per active XAccount)
    ↓
ThreadIngestionService.ingest_tweet_with_context()
  - Creates ContentSources for tweets
  - Fetches thread/quote/repost context
  - Crawls URLs via Firecrawl
  - Downloads media + OCR
  - Creates ContentBundle
    ↓
ContentBundle callbacks (after_create_commit)
  - ClassifyContentJob (channel classification)
  - EvaluatePostWorthinessJob (if @garrytan)
    ↓
EvaluatePostWorthinessJob (if worthy)
    ↓
GeneratePostFromBundleJob
  - PostGenerationService.generate!
  - Creates draft Post with featured image
```

### Managing Active Accounts

Only **active** X accounts are synced. Currently only @garrytan is active:

```bash
# List accounts with status
bin/rails runner "XAccount.pluck(:username, :active).each { |u, a| puts \"#{u}: #{a}\" }"

# Activate/deactivate an account
bin/rails runner "XAccount.find_by(username: 'garrytan').update!(active: true)"
bin/rails runner "XAccount.find_by(username: 'growsf').update!(active: false)"
```

### Manual Sync

```bash
# Sync all active accounts now
bin/rails runner "XSyncAllJob.perform_now"

# Sync specific account with verbose output
bin/rails runner "XIngestionJob.perform_now(XAccount.find_by(username: 'garrytan').id, verbose: true)"
```

### Viewing Scheduled Jobs

```bash
# Check recurring task schedule
bin/rails runner "puts YAML.load_file('config/recurring.yml')['production'].keys"

# Check pending jobs
bin/rails runner "puts SolidQueue::Job.where(finished_at: nil).count"
```

## Redis

Redis is used for IP block hit counters, Rack::Attack throttle tracking, and Rails.cache in production.

### Setup

`bin/setup-workspace` handles this automatically (Step 2b). Manual setup:

```bash
brew install redis
brew services start redis        # auto-starts on boot
echo "REDIS_URL=redis://localhost:6379/0" >> .env
```

### Configuration

- `config/initializers/redis.rb` — `REDIS_POOL` (ConnectionPool with NullPool fallback)
- `config/environments/production.rb` — `config.cache_store = :redis_cache_store`
- Production: `REDIS_URL` env var (set via `fly secrets`)
- Dev without Redis: falls back to `NullPool` (returns nil for all operations, no errors)

### Verify

```ruby
REDIS_POOL.with { |r| r.ping }  # => "PONG" (or nil if NullPool)
```

## IP Blocking & Anti-Abuse

### Architecture

```
Request → Rack::Attack (rack_attack.rb)
            ├── Blocklist check: IpBlock.match_block(ip)
            │     └── Stealth 200 empty body (attacker doesn't know they're blocked)
            ├── Allowlist bypass: IpBlock.allowed?(ip)
            └── Throttle rules (signup, login, fingerprint)
                  └── Redis HINCRBY for cross-process counters
```

### Key Files

| File | Purpose |
|------|---------|
| `app/models/ip_block.rb` | Block/Allow records, CIDR matching, `HitCounter` concern |
| `app/models/identity_block.rb` | Name/email blocklist, cache-based matching, fail-open design |
| `config/initializers/rack_attack.rb` | Blocklist, allowlist, throttle rules, stealth responder |
| `app/controllers/admin/blocks_controller.rb` | Unified admin index for IP, device, and identity blocks |
| `app/controllers/admin/ip_blocks_controller.rb` | Admin CRUD for IP blocks |
| `app/controllers/admin/identity_blocks_controller.rb` | Admin CRUD for identity (name/email) blocks |
| `app/services/identity_block_enforcer.rb` | Enforcement service: blocks user + device + IP on match |
| `app/views/admin/blocks/index.html.erb` | Unified admin UI at `/admin/blocks` |

### Admin UI (`/admin/blocks`)

- **Add blocks/allows** with IP or CIDR, reason, optional expiry
- **Blocklist** shows hits (24h from Redis), affected users (linked), GeoIP location
- **Allowlist** overrides blocks (e.g., office IP in a blocked subnet)
- From `/admin/users?ip=X`: "Block this IP" (instant) and "Block Subnet" (prefill /24)
- From `/admin/users/:id` show page: "Block" and "Block Subnet" links next to each IP

### Console Commands

```ruby
# Check if an IP is blocked
IpBlock.blocked?("1.2.3.4")

# Find which block matches
IpBlock.match_block("1.2.3.4")  # => BlockMatch(id:, ip_cidr:) or nil

# Get /24 subnet for an IP
IpBlock.subnet_for("1.2.3.4")   # => "1.2.3.0/24"

# Hit counts for last 24h
IpBlock::HitCounter.counts_for(IpBlock.blocks.pluck(:id), hours: 24)

# View all active blocks
IpBlock.blocks.includes(:blocked_by).each { |b| puts "#{b.ip_cidr} — #{b.reason} by #{b.blocked_by&.name}" }
```

### Important Notes

- Blocks use PostgreSQL `inet` column with GiST index for CIDR range matching
- Stealth mode: blocked requests get `200 OK` with empty body (not 403)
- Private/loopback IPs (`127.0.0.1`, `::1`, `10.x`, `192.168.x`) cannot be blocked (model validation)
- `match_block` is fail-open: any exception returns nil (never accidentally blocks)
- Hit counts stored in Redis with 48h TTL, auto-expire

## Device Fingerprinting

Tracks devices across accounts to detect ban evasion.

### How It Works

1. **Device ID** — httponly signed cookie (`_gl_did_<port>`) set on first visit, backed up to localStorage
2. **Browser Fingerprint** — JS collects screen, timezone, language, plugins, canvas hash → POST to `/device_fingerprints`
3. **Sightings** — on each login, `DeviceSighting` links user + device + IP + timestamp
4. **Cross-account detection** — admin user show "Devices" tab shows if a device is shared with other accounts

### Key Files

| File | Purpose |
|------|---------|
| `app/javascript/controllers/device_fingerprint_controller.js` | Stimulus controller, collects fingerprint |
| `app/controllers/device_fingerprints_controller.rb` | Receives fingerprint POST, upserts records |
| `config/initializers/cookie_names.rb` | Port-scoped cookie names for dev isolation |
| `app/controllers/concerns/authentication.rb` | Records sighting on login |
| `app/views/admin/users/show.html.erb` | "Devices" tab on user profile |

### Console Commands

```ruby
# Find devices for a user
user = User.find(123)
user.device_sightings.includes(:device_fingerprint).each do |s|
  puts "#{s.device_fingerprint.device_id.first(8)}... — #{s.ip_address} — #{s.created_at}"
end

# Find all users who share a device with a blocked user
blocked = User.blocked
DeviceSighting.joins(:device_fingerprint)
  .where(device_fingerprints: { id: DeviceSighting.where(user: blocked).select(:device_fingerprint_id) })
  .where.not(user: blocked)
  .includes(:user).map(&:user).uniq
```

## Identity Blocks (Name/Email Blocklist)

Admin-editable name/email blocklist. Matching registrations auto-block user + device + IP. Managed at `/admin/blocks`.

### Rake Tasks

```bash
rake identity_blocks:scan   # Scan active users against identity blocks (informational only, no auto-block)
```

## Daily Block Report

Automated email sent to all admins at 8am PT daily.

### What It Includes

- **Device Alerts** (red) — blocked users' devices appeared on new accounts in 24h
- **Active Blocks** — per-block: hits, GeoIP, affected users (linked to admin), false positive warnings
- **Block Candidates** (yellow) — IPs throttled 5+ times, not yet blocked
- **Allowlist** — current allowlist entries

All user names in the email link directly to their admin profile.

### Key Files

| File | Purpose |
|------|---------|
| `app/services/ip_block_report_service.rb` | Generates report data |
| `app/jobs/ip_block_report_job.rb` | Thin orchestration, skips if nothing to report |
| `app/views/admin_mailer/ip_block_report.html.erb` | HTML email template |
| `config/recurring.yml` | `ip_block_report_daily` at `0 16 * * *` (8am PT = 16:00 UTC) |

### Manual Trigger

```ruby
# Preview the email
report = IpBlockReportService.new.generate
AdminMailer.ip_block_report(report).deliver_now  # opens in letter_opener locally

# Check report data without sending
pp IpBlockReportService.new.generate
```

## Email Digests

Personalized weekly email digests generated by AI, reviewed by admin, sent via Resend.

### Admin UI

Manage digests at `/admin/digests`:
1. **Create** — select frequency (weekly) and audience (active/all), optionally add special instructions
2. **Review** — DigestReviewer shows side-by-side markdown editor + live HTML preview per user
3. **Actions** — Approve & Queue, Approve & Send (immediate), Skip, Regenerate (re-run LLM)
4. **Send** — Send All Queued sends all approved emails

### Cron Jobs

| Job | Schedule | Description |
|-----|----------|-------------|
| `ReadingChannelSyncService` | Daily at 2am | Sync reading behavior into channel preferences |
| `DigestGenerationJob` | Saturday 9pm | Generate weekly digest (Garry reviews Sunday morning) |

### Rake Tasks

```bash
# Backfill first names for all users (LLM extraction from display_name)
bin/rails users:backfill_first_names

# Backfill channel preferences from membership applications
bin/rails channels:backfill_users

# Scrape avatars from social connections for users without avatars
bin/rails avatars:scrape

# Backfill funnel snapshots (visitors/signups/applications per day from PostHog + DB)
bin/rails funnel:backfill           # last 90 days (default)
bin/rails "funnel:backfill[180]"    # custom range

# Backfill retention snapshots (WAU sets per week for cohort retention matrix)
bin/rails retention:backfill           # last 12 weeks (default)
bin/rails "retention:backfill[24]"     # custom range
```

### Manual Digest Generation

```bash
# Generate a weekly digest manually (instead of waiting for cron)
bin/rails runner "DigestGenerationService.new.generate!('weekly', 'manual')"

# Generate for all users (including non-active)
bin/rails runner "DigestGenerationService.new.generate!('weekly', 'manual', audience: 'all')"

# Regenerate a specific email
bin/rails runner "DigestEmailGenerationJob.perform_now(DIGEST_EMAIL_ID)"
```

### Digest Pipeline

```
DigestGenerationService.generate!
    ↓
Create DigestRun + DigestEmail per user
    ↓
DigestEmailGenerationJob (per email, bulk queue)
  1. DigestContextBuilder — assemble user context
  2. DigestPromptBuilder — build LLM prompt
  3. DigestWriterService — call Claude Haiku
    ↓
Admin reviews at /admin/digests/:id
    ↓
DigestSendService → DigestMailJob → DigestMailer (Resend)
    ↓
Replies → ResendWebhooksController → ProcessDigestReplyJob
```

### Eval Suite

```bash
# Run digest email evals (real LLM calls, costs money)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/digest_email_eval_test.rb 2>&1 | tee /tmp/digest_eval.txt &

# Single test case
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/digest_email_eval_test.rb -n /active_yimby/ 2>&1 | tee /tmp/digest_eval.txt &
```

## Welcome Emails

Personalized AI-generated welcome emails sent to newly approved members.

### Rake Tasks

```bash
# Generate welcome emails for applied members who don't have one yet (safe, idempotent)
bin/rails welcome:generate

# Regenerate ALL welcome emails for applied members (deletes unsent, re-generates)
bin/rails welcome:regenerate
```

**When to use:**
- `welcome:generate` — After approving new members, or to backfill missing emails
- `welcome:regenerate` — After changing the welcome prompt (regenerates all unsent emails)

**Logs:** `log/welcome_generate.log`, `log/welcome_regenerate.log`

### Backfill stuck v2 applicants (outreach + welcome)

For v2 (conversational onboarding) applicants left stranded by a SolidQueue blip during a submission spike — both the missing-outreach-draft case and the welcome-stuck-in-generating case. Mirrors the admin "Batch Generate" button but adds safety rails: preserves admin-cancelled drafts, replays missing screenings, isolates per-record failures, and caps total job count by default.

```bash
# Dry-run (default) — lists who would be processed, enqueues nothing
bin/rails applicants:generate_missing_outreach

# Actually enqueue (capped at 50 jobs by default; logs to log/applicants_generate_missing_outreach.log)
EXECUTE=1 bin/rails applicants:generate_missing_outreach

# Raise the cap or bypass entirely
MAX_BATCH=100 EXECUTE=1 bin/rails applicants:generate_missing_outreach
FORCE=1 EXECUTE=1 bin/rails applicants:generate_missing_outreach
```

**Behavior:**
1. **Outreach phase** — for each v2 applied membership with no `outreach_conversation_id` and no non-cancelled step_1 outreach draft, enqueues `OutreachEmailGenerationJob` (and `ApplicantScreeningJob` if the user lacks a screening). Drafts then appear in the admin Membership Reviewer for manual review and send.
2. **Welcome phase** — for each v2 applied user whose `welcome` UserEmail is stuck in `generating`, re-enqueues `WelcomeEmailGenerationJob`. The job's `find_or_create_email` reuses the existing row, so the stuck record is not destroyed. Important: `WelcomeMailJob` (`app/jobs/welcome_mail_job.rb:8`) refuses to send anything not in `approved`/`sending`, so a stuck `generating` row blocks the admin "Approve" action from firing the welcome email — fixing both phases together is required to actually approve these applicants.

### Admin UI

Manage welcome emails in the Membership Reviewer (`/admin/memberships/review`):
1. **Review** — See applicant info + welcome email preview side-by-side
2. **Generate** — Click "Generate Welcome Email" for applicants without one
3. **Regenerate** — Click regenerate button to re-run LLM for a single applicant
4. **Approve & Send** — Approve membership + send welcome email in one action

### Pipeline

```
WelcomeEmailGenerator.new(user).generate!
    ↓
Find relevant articles via RAG (civic_issues, most_broken, influential_leader)
    ↓
WelcomePromptBuilder — system prompt with voice rules, user essays, articles
    ↓
LlmEmailWriter — Claude call with forced tool use, banned phrase retry
    ↓
UserEmail (email_type: "welcome", status: "generated")
    ↓
Admin approves → UserMailer#welcome → Resend API
```

### Eval Suite

```bash
# Run welcome email evals (real LLM calls, costs money)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/welcome_email_eval_test.rb 2>&1 | tee /tmp/welcome_eval.txt &

# Single test case
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/welcome_email_eval_test.rb -n /ideal_yimby/ 2>&1 | tee /tmp/welcome_eval.txt &
```

## Eval Cache

Cache location: `~/.garryslist_eval_cache/` (shared across workspaces). Cache auto-invalidates when prompt-contributing source files change (checksummed via `PROMPT_SOURCE_FILES` in each runner).

### Rake Tasks

```bash
# Verify all cache entries (JSON validity, version, data presence)
bin/rails eval:cache:verify

# Per-suite file count and disk usage
bin/rails eval:cache:stats

# Compare traced file dependencies against PROMPT_SOURCE_FILES per runner
bin/rails eval:cache:traced_files
```

### Env Vars

| Variable | Purpose |
|----------|---------|
| `EVAL_CACHE=0` | Disable caching for this run (on by default) |
| `EVAL_CACHE_CLEAR=1` | Clear all cached results before running |
| `EVAL_JUDGE_CACHE=0` | Skip cached judge scores (rerun judges fresh) |

## Rake Tasks

### Workspace Management

Each Conductor workspace or Claude Code worktree uses its own database via the `INSTANCE` env var. Databases are named `garryslist_development_{name}` (e.g., `garryslist_development_hongkong`).

```bash
bin/setup-workspace                    # Setup workspace (auto-detects Conductor vs Claude Code worktree)
bin/setup-workspace kolkata            # Setup with specific name
bin/setup-workspace --restore          # Force prod backup restore (even outside worktree)
bin/teardown-workspace                 # Drop all databases for this workspace
bin/teardown-workspace --remove        # Also remove git worktree
bin/rails workspace:selftest           # Verify setup/teardown scripts work
```

**What `bin/setup-workspace` does:**
- Creates `.env` with `INSTANCE=<name>`
- Creates development and test databases
- Runs migrations
- Copies credential keys (walks up directory tree to find sibling workspace keys)
- For Claude Code worktrees: restores latest prod backup, writes `.claude/launch.json` with deterministic port (4000-4999 range, hashed from worktree name)
- Non-interactive backup restore uses `CONFIRM_RESTORE=1` internally

**Claude Code worktrees:** Created by `EnterWorktree` at `.claude/worktrees/<name>`. Run `bin/setup-workspace` after creating a worktree — it auto-detects the worktree context.

**One-off data sync after fresh DB / new environment:** Some `/elections` partner-org data is not covered by `db:schema:load` (it lives in seed scripts / one-off rake tasks, not migrations — migrations don't survive `db:schema:load`). After provisioning a fresh staging or prod DB, run once:

```bash
bin/rails elections:backfill_voter_guide_partners   # CalMatters + 21st Century Alliance logos
```

Idempotent — safe to re-run.

### X (Twitter) Sync

**Two main tasks:**
```bash
# INGEST - Fetch and process new tweets
bin/rails x:ingest                              # Since last sync (cron behavior)
bin/rails "x:ingest[2026-01-01]"               # Backfill from date
bin/rails "x:ingest[2026-01-01,2026-01-15]"    # Date range

# REINGEST - Re-process existing posts (SAFE - no deletion!)
bin/rails "x:reingest[2026-01-01]"             # Re-process draft/rejected posts only
bin/rails "x:reingest[2026-01-01,2026-01-15]"  # Date range
```

**Environment flags:**
```bash
# Use cached XPosts (skip X API fetch) - REQUIRES date range
skip_fetch=true bin/rails "x:ingest[2026-01-01]"

# Sequential mode (verbose logging, runs inline)
sequential=true bin/rails "x:ingest[2026-01-01]"
sequential=true bin/rails "x:reingest[2026-01-01]"

# Include published/hidden/archived posts (default: drafts only)
REINGEST_PUBLISHED=1 bin/rails "x:reingest[2026-01-01]"
```

**Utility tasks:**
```bash
bin/rails x:stats    # Show XPost statistics
bin/rails x:test     # Test X API connection
```

**x:ingest pipeline:**
1. **Fetch** - Get tweets from X API (or use cached XPosts with skip_fetch)
2. **Classify** - Batch classification into channels (15 tweets/LLM call)
3. **Process** - For each worthy/unclear tweet, ProcessJob runs:
   - Ingest (ContentSource + bundle creation)
   - Parallel I/O (crawl URLs, OCR images, transcribe videos)
   - Evaluate worthiness
   - Generate draft post

**x:reingest pipeline (same as Admin UI "Reingest" button):**
1. **Process pending** - Create ContentSources from URLs in user_prompt
2. **Discover** - Find missing thread items, quotes from X API
3. **Parallel I/O** - Re-crawl URLs, re-OCR images, re-transcribe videos
4. **Regenerate** - Fresh post content (PRESERVES Post ID and permaslugs!)

**Safety guarantees:**
- x:ingest is idempotent (safe to run multiple times)
- x:reingest NEVER deletes posts - preserves Post IDs for URL stability
- Old x.rake backup at `lib/tasks/x_old.rake`

### Story Clustering & Regeneration

Clusters published posts into Stories via LLM, then regenerates titles/TLDRs/commentary for touched stories. Includes automatic dedup (merges stories with >50% post overlap). Runs daily at 7am PT via cron, or manually via rake task.

**Rake tasks:**
```bash
# Enqueue async job (default — returns immediately)
bin/rails stories:regenerate

# Run synchronously with verbose logging
SYNC=1 bin/rails stories:regenerate

# Regenerate a single story (always sync, skips clustering)
bin/rails 'stories:regenerate[42]'
```

**Cron:** 7am PT daily (via `StoryReingestJob` in `recurring.yml`)

**Log file:** `log/stories_regenerate.log` (sync mode only)

**Pipeline:**
1. **Consolidate duplicates** — merge stories with >50% post overlap (admin-edited <14d protected)
2. **LLM clustering** — Sonnet groups published posts into stories
3. **Overlap guard** — prevent LLM from recreating just-merged duplicates
4. **Regeneration** — title, TLDR, per-post commentary for touched stories

**Admin UI:** `/admin/stories` list, `/admin/stories/:id` detail (includes manual merge dropdown)

### News Scan (Story Finder)

Scans the web via Exa API for news articles per channel, then uses Sonnet to cluster results into scored story pitches with editorial briefs. Runs automatically 3x/day via cron, or manually via rake task.

**Rake tasks:**
```bash
# Scan all active channels
bin/rails news:scan

# Scan a single channel (fuzzy name match)
bin/rails "news:scan[Housing]"
bin/rails "news:scan[Housing & YIMBY]"

# Show scan statistics
bin/rails news:status
```

**Kill file:** `touch tmp/.kill.news_scan`

**Pipeline:**
1. **Exa Search** — 20 results per channel, last 3 days, category=news
2. **Dedup** — Skip articles seen in last 7 days
3. **Sonnet Briefing** — For channels with 3+ new articles, cluster into scored story pitches
4. **Auto-dismiss** — Clusters scoring below 40 are auto-dismissed

**Safety:** Idempotent (7-day URL dedup prevents duplicates). Per-channel errors don't abort the scan.

**Cron:** 6am, 12pm, 6pm PT (via `NewsScanJob` in `recurring.yml`)

**Admin UI:** Story Finder tab on channel show (`/admin/channels/:id`) and story show (`/admin/stories/:id`) pages.

### News Bias Analysis (v3)

v3 adds a commentary quality detector alongside the existing news bias detector. Articles are routed through one or both pipelines based on publication `outlet_mode` and per-article content classification.

**Analysis modes:**
| Mode | What runs | When |
|------|-----------|------|
| `news` | News bias detector only | Default for news publications |
| `commentary` | Commentary quality detector only | Publications with `outlet_mode: commentary` (e.g. Garry's List) |
| `dual` | Both detectors | Publications with `outlet_mode: dual`, or auto-escalation from Cat 10 (unlabeled opinion) |

**Full reset + re-analyze (v3 clean slate):**
```bash
bin/rails news_bias:reset              # Nuke all analyses, mentions, queued jobs
bin/rails news_bias:analyze_all        # Queue all articles with v3 routing
```

**Dev mode (10 articles per publication — fast iteration):**
```bash
bin/rails news_bias:reset
DEV_MODE=1 bin/rails news_bias:analyze_all
```

**Other tasks:**
```bash
bin/rails news_bias:reanalyze_v2       # Re-analyze articles missing v2 data (violation_scores)
bin/rails news_bias:analyze_blog_posts # Link + analyze Garry's List blog posts
bin/rails news_bias:resync_blog_posts  # Re-sync blog posts via BlogPostRagService then re-queue
bin/rails news_bias:backfill_mentions  # Backfill figure/entity mentions from sourcing_analysis
bin/rails news_bias:backfill_authors   # Extract missing author bylines from metadata/markdown
bin/rails news_bias:backfill_unworthy  # Convert failed analyses with content errors to unworthy
bin/rails news_bias:regenerate_insights # Queue AI insight generation for publications with 20+ articles
bin/rails news_bias:reclean            # Re-clean articles with truncated clean_content
FORCE=1 bin/rails news_bias:reclean    # Re-clean ALL articles
bin/rails news_bias:preview_clean      # Preview regex cleaner output (read-only)
ID=123 bin/rails news_bias:preview_clean # Inspect a specific article
```

**Eval suites (real LLM calls, costs money):**
```bash
# Content classification (Haiku calls — classifies news vs opinion)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/content_classification_eval_test.rb 2>&1 | tee /tmp/content_class_eval.txt &

# News bias analyzer (Haiku+Sonnet calls)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/news_bias_eval_test.rb 2>&1 | tee /tmp/news_bias_eval.txt &

# Commentary quality analyzer (Haiku+Sonnet calls)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/commentary_eval_test.rb 2>&1 | tee /tmp/commentary_eval.txt &
```

**Publication outlet_mode:** Set in admin at `/admin/publications/:id/edit`. Options: News (default), Commentary only, Dual scan (both).

### Publications Sync
```bash
bin/rails publications:list             # List publications with article counts
bin/rails publications:sync[slug]       # Sync single publication
bin/rails publications:sync_all         # Sync all active publications
bin/rails publications:analyze[slug]    # Preview URL discovery
```

### Content Maintenance
```bash
bin/rails content_sources:canonicalize_urls  # Normalize URLs, merge duplicates
bin/rails content_sources:find_duplicates    # Find potential duplicates
```

### Block List

```bash
# Full pipeline: sync blocks + mutes, hydrate, enrich, classify, scan members
bin/rails blocklist:process

# Force re-sync all (ignore staleness, re-fetch everything from X API)
FORCE=1 bin/rails blocklist:process

# Stats (read-only, no API calls)
bin/rails blocklist:stats

# Import from Twitter data export (one-time, then run blocklist:process)
bin/rails "blocklist:import[path/to/block.js]"
```

**Pipeline stages:**
| Stage | What it does | X API calls? |
|-------|-------------|--------------|
| 1. Sync blocks | Fetch blocked accounts from X API | Yes (skips recently synced unless FORCE) |
| 2. Sync mutes | Fetch muted accounts from X API | Yes (skips recently synced unless FORCE) |
| 3. Hydrate | Look up profile data for file-imported accounts | Yes (only if pending accounts exist) |
| 4. Enrich | Fetch tweets + AI summary for unenriched accounts | Yes (X API for tweets, Haiku for summary) |
| 5. Classify | AI-tag accounts into categories | No (Haiku only) |
| 6. Scan | Match members against blocked/muted accounts | No (DB only) |

**Idempotent:** Safe to run multiple times. Skips recently synced (24h), already enriched, already classified. Re-running within 24h is nearly free (sync terminates after 1 page of already-synced accounts).

**Web UI:** Also updates pipeline cache, so the admin Block & Mute List page shows live progress when run from CLI.

**Rate limits:** X API returns 1000 users/page, 15 requests per 15-min window. A full 43K+ scan takes several rate limit windows. The task auto-waits on rate limits.

**Kill file:** `touch tmp/.kill.blocklist` to stop gracefully.

### Twitter Archive Import

```bash
# Twitter Archive Import (full pipeline)
bin/rails "twitter_archive:import[/path/to/archive]"

# With optional stages
CRAWL_URLS=1 ENRICH_CONTEXT=1 X_API_TIER=pro bin/rails "twitter_archive:import[/path]"

# Individual stages (can run independently)
bin/rails twitter_archive:enrich_context    # Fetch thread context from X API
bin/rails twitter_archive:fetch_quotes      # Fetch quoted tweet content
bin/rails twitter_archive:crawl_urls        # Crawl external URLs via Firecrawl
bin/rails twitter_archive:build_bundles     # Create ContentBundles
bin/rails twitter_archive:export_seeds      # Export to db/seeds/garry_tweets/

# Utilities
bin/rails twitter_archive:preview[/path]    # Stats without importing
bin/rails twitter_archive:verify            # Check import results
bin/rails twitter_archive:cleanup_existing  # Remove non-political tweets (interactive)
FORCE=1 bin/rails twitter_archive:cleanup_existing  # Skip confirmation
```

### Media Import & Processing

```bash
# Import tweet media from archive to S3
bin/rails twitter_archive:import_media      # Upload images/videos to S3
# Log: log/twitter_archive/media_import.log

# Download article featured images (og:image)
bin/rails twitter_archive:download_article_images  # Download og:image from articles
bin/rails twitter_archive:verify_article_images    # Check which articles have images
# Log: log/twitter_archive/article_images.log

# Run OCR on images (extracts text using Claude Vision)
bin/rails twitter_archive:run_ocr           # Extract text from all images
# Log: log/twitter_archive/media_ocr.log

# Regenerate OG image variants (1200x630 JPEG for social sharing)
bin/rails media:backfill_og_variants        # Backfill missing OG variants
FORCE=1 bin/rails media:backfill_og_variants  # Regenerate ALL (delete & recreate)
```

**Media Storage:**
- All media stored in S3 bucket: `garryslist-prod`
- S3 key format: `content_media/{source_id}.{ext}`
- `source_id` is Twitter media_id (tweets) or UUID (articles)
- Stable keys allow seed export/import across machines

### Database

```bash
bin/rails db:seed                    # Load all seeds
bin/rails db:reset                   # Drop, create, migrate, seed
```

### Database Backups

Automated daily backups to S3 with smart retention (7 daily, 3 weekly, 12 monthly).

```bash
bin/rails db:backup:create           # Create backup and upload to S3
bin/rails db:backup:list             # List backups with retention status
bin/rails db:backup:restore[file]    # Download and restore (prompts for confirmation)
CONFIRM_RESTORE=1 bin/rails "db:backup:restore[latest,prod]" 2>&1  # Non-interactive restore of latest prod backup
bin/rails db:backup:rotate           # Apply retention policy manually
bin/rails db:backup:cron             # Create + rotate (what the scheduled job runs)
bin/rails db:backup:cache:list       # Show locally cached backup files
bin/rails db:backup:cache:clear      # Delete all cached backups
```

**Storage:** `s3://garryslist-prod/db_backups/dev/` or `db_backups/prod/`

**Filename format:** `YYYY-MM-DD-xxxxx.sql` (5-char random suffix)

**Scheduled:** Daily at 3am via `DbBackupJob` (see `config/recurring.yml`)

**Local S3 Cache:** Backup files downloaded from S3 are cached in `~/.garryslist_cache/prod_db_cache/`. When restoring the same backup across multiple worktrees, S3 is only hit once. Uses atomic downloads (`.downloading` → rename) to prevent corruption from interrupted transfers. Cache is shared across all Conductor workspaces/worktrees.

**Restore examples:**
```bash
bin/rails db:backup:list                                              # Find the backup
bin/rails db:backup:restore[2026-01-31-a3f2x.sql]                    # Restore specific backup (interactive)
CONFIRM_RESTORE=1 bin/rails "db:backup:restore[latest,prod]" 2>&1    # Load latest prod backup (non-interactive)
```

### Staging DB Restore (Fly Managed Postgres)

The standard `db:backup:restore` rake task uses `dropdb`/`createdb`, which Fly's managed Postgres doesn't allow (fly-user lacks superuser). This is what actually worked to restore prod data to staging (April 2026).

**What we tried that failed:**
1. **Rake task restore** — downloaded the 1.3GB backup fine, but failed at `dropdb` because Fly's fly-user doesn't have permission to drop/create databases
2. **Direct pg_restore with --clean on staging** — S3 credentials can't list the backup bucket from staging, so we can't get the dump file onto the machine
3. **Piping pg_dump table-by-table via fly ssh** — partially worked (users landed, digest_runs landed) but posts and user_emails got 0 rows due to FK dependencies on tables we didn't include
4. **Connecting as postgres superuser** — pgbouncer only allows fly-user, can't bypass

**What actually worked:**

1. **Downloaded prod backup locally** — already cached at `~/.garryslist_cache/prod_db_cache/` (1.3GB, pg_dump custom format). Use `bin/rails 'db:backup:restore[latest,prod]'` in dev to download if not cached.

2. **Dropped all 249 FK constraints on staging** — fly-user can't disable triggers or set `session_replication_role`, but CAN drop/add constraints. Scripted them all first so we could re-add later. Used `information_schema.table_constraints` queries piped through `fly ssh console --app garryslist-staging -C "psql '$DB_URL'"`.

3. **Piped data via pg_restore --data-only → fly ssh → staging psql** — converted the backup to SQL locally, injected `TRUNCATE CASCADE` before each table's COPY block, piped 1.5M lines through. ~12 minutes total.
   ```bash
   BACKUP=~/.garryslist_cache/prod_db_cache/<backup-file>.sql
   DB_URL="postgresql://fly-user:<password>@pgbouncer.<cluster>.flympg.net/fly-db"

   pg_restore --data-only --no-owner --no-acl -f - "$BACKUP" | \
     perl -pe 'if (/^COPY public\.(\S+)\s/) { print "TRUNCATE TABLE public.$1 CASCADE;\n"; }' | \
     grep -v '\\restrict' | \
     fly ssh console --app garryslist-staging -C "psql '$DB_URL'"
   ```

4. **Manually loaded posts + content_sources** — these two tables failed silently in step 3 because their search vector triggers called functions with a stale row-type signature. Fixed by disabling the trigger, loading the single table, re-enabling:
   ```bash
   echo "ALTER TABLE posts DISABLE TRIGGER posts_search_vector_update;" | fly ssh console --app garryslist-staging -C "psql '$DB_URL'"
   pg_restore --data-only --no-owner --no-acl -t posts -f - "$BACKUP" | grep -v '\\restrict' | fly ssh console --app garryslist-staging -C "psql '$DB_URL'"
   echo "ALTER TABLE posts ENABLE TRIGGER posts_search_vector_update;" | fly ssh console --app garryslist-staging -C "psql '$DB_URL'"
   # Repeat for content_sources (trigger: content_sources_search_vector_update)
   ```

5. **Re-added all 249 FK constraints** — all succeeded, confirming data integrity.

**The core problem:** There's no straightforward way to do a full database restore on Fly's managed Postgres without database owner permissions. This approach sidesteps it by restoring from local, with FKs temporarily removed.

### Production Database Proxy

Access the production database from your local machine via Fly's managed Postgres proxy.

```bash
bin/rails db:prod:start            # Start proxy in background (port 16380)
bin/rails db:prod:stop             # Stop proxy
bin/rails db:prod:status           # Check if running
bin/rails db:prod:credentials      # Re-fetch and cache credentials
bin/rails db:prod:clear_credentials  # Clear cached credentials
```

**Query production:**
```bash
PROD_DB=1 bin/rails runner "puts User.count"
PROD_DB=1 bin/rails console        # Interactive console (be careful!)
```

**How it works:**
1. `db:prod:start` runs `fly mpg proxy` in the background
2. Credentials are fetched from production and cached locally
3. `PROD_DB=1` tells Rails to connect through the local proxy

**Files:**
- `~/.garryslist/prod_db/proxy.pid` - Proxy PID file (machine-global)
- `~/.garryslist/prod_db/credentials_url` - Cached credentials (machine-global)

### Gold Standard Seeds (Export/Import)

Export and import all content for reproducible deployments. Includes all objects needed for PostGeneration.

```bash
# SIMPLE: One command does everything (idempotent, safe to run anytime)
bin/rails seeds:full_load
```

This downloads seeds from S3, imports data, re-attaches media/images from S3, and rebuilds RAG embeddings. Run it on a fresh deployment or to restore missing data.

**Individual commands (if needed):**
```bash
# Export current database to db/seeds/*.json
bin/rails seeds:export

# Upload seeds to S3
bin/rails seeds:upload

# Download seeds from S3
bin/rails seeds:download

# Import from db/seeds/*.json
bin/rails seeds:import

# Fix media ID references (if import was done with old seeds)
bin/rails seeds:fix_media_ids

# Re-attach ContentMedia files from S3
bin/rails seeds:attach_media

# Re-attach Post featured images from ContentMedia
bin/rails seeds:attach_images

# Show seed file sizes
bin/rails seeds:stats
```

**What's exported:**
- XAccounts, XPosts (raw tweet data)
- ContentSources (with parent relationships for threads/quotes)
- ContentMedia (with s3_key, extracted_text, visual_description)
- Channels, ContentBundles, ContentBundleItems
- TweetLinks (tweet → article relationships)
- Posts, PostClassifications

**What's NOT exported (regenerate after import):**
- ContentChunks (embeddings) - regenerate with `bin/rails rag:sync`
- Active Storage attachments - re-attached from S3 by `seeds:attach_media` and `seeds:attach_images`

**Typical workflow for new deployment:**
```bash
bin/rails db:create db:migrate db:seed  # Standard setup
bin/rails seeds:full_load               # Does everything else
```

### Video Transcription

Uses **Groq Whisper** (`whisper-large-v3-turbo`) - 228x real-time, $0.04/hour.

```bash
bin/rails transcription:stats          # Estimate cost before running
bin/rails transcription:list           # Show videos needing transcription
bin/rails transcription:all            # Batch transcribe all videos
bin/rails 'transcription:one[ID]'      # Single video for testing
```

### RAG (Embeddings)

```bash
bin/rails rag:sync                  # Idempotent - syncs posts + generates all missing embeddings
bin/rails rag:stats                    # Show RAG statistics
bin/rails 'rag:search[query]'          # Test search
```

`rag:sync` does two things:
1. Syncs all published Posts to RAG (creates ContentSources for them)
2. Generates embeddings for any ContentSource missing chunks

**Re-index all content with new chunking (RECHUNK=1):**

After deploying chunking algorithm changes (TextChunker, SemanticTextChunker, LlmTextChunker), re-index all content so existing chunks use the new algorithm:

```bash
# Production (via fly ssh — runs in background)
fly ssh console -C "nohup RECHUNK=1 bin/rails rag:sync > /tmp/rechunk.log 2>&1 &" --app garryslist

# Staging
fly ssh console -C "nohup RECHUNK=1 bin/rails rag:sync > /tmp/rechunk.log 2>&1 &" --app garryslist-staging

# Local
RECHUNK=1 bin/rails rag:sync
```

What RECHUNK=1 does:
1. Deletes all chunks from worthy non-blog ContentSources (fast SQL DELETE)
2. Resets `content_hash` on blog post ContentSources (forces re-sync)
3. Deletes all media chunks
4. Steps 2-4 of `rag:sync` then re-create chunks with the new algorithm

Jobs trickle through the `:low` queue via SolidQueue (~1-4 hours for full re-index, ~$0.50-$2.00 in embedding costs). The app serves requests normally during re-indexing.

### Writing Sample RAG Backfill

Backfill RAG embeddings for existing writing samples that have content but no chunks:

```bash
bin/rails writing_samples:backfill_rag    # Ingest existing writing samples into RAG
```

- Finds writing samples with `raw_content` present but no `content_chunks`
- Sets `garrylist_worthy: true` (required for ContentIngestionService eligibility)
- Runs `ContentIngestionService.new(source).ingest` per source
- Idempotent: ContentIngestionService deduplicates via content hash
- Progress logged per source

### User Memories

Extract UserMemory records from membership application essays. Memories give the chat system context about who users are, what they care about, and what motivates them civically.

**Automatic extraction:** When a new applicant submits their application, `ApplicantScreeningService` automatically extracts memories from their essays (grew_up, civic_anger_story, most_broken, influential_leader) as the final pipeline step. No manual action needed.

**Backfill existing members:**
```bash
bin/rails memories:backfill_applications    # Extract memories from all existing applications
```

- Processes memberships with status applied/approved/active that have essay data
- Idempotent: skips memberships already extracted (keyed on `source_context: "membership_application:{id}"`)
- Sequential: ~3-4 seconds per user (1 Haiku call + embedding generation)
- Log file: `log/memory_backfill.log`
- Kill file: `touch tmp/.kill.memory_backfill`

**How it works:**
```
Membership essays (4 fields)
    ↓
ApplicationMemoryExtractor
    ↓
Haiku LLM → JSON array of facts
    ↓
UserMemory records (type: "fact", source_context: "membership_application:{id}")
    ↓
Channel linking via Channel.find_for_issue (for issue/politician memories)
```

**Verify memories for a user:**
```bash
bin/rails runner "User.find(ID).memories.where(\"source_context LIKE 'membership_application%'\").each { |m| puts \"[#{m.category}] #{m.content} (#{m.confidence}%)\" }"
```

### Chat Message Classification

Classify unclassified user chat messages into channels via Haiku LLM. Populates `channel_id` and `classified_at` on `chat_messages` for the `/admin/chats` topic heatmap.

```bash
bin/rails chat:classify    # Classify all unclassified user messages
```

- Uses `ChatMessageClassifierService` with Haiku (cheap, fast)
- Log file: `log/chat_classify.log`
- New messages are auto-classified via `ChatMessageClassificationJob` (5-min delayed, cache-deduped)
- Run this once after deploy to backfill existing messages

### Recovery

```bash
bin/rails recovery:status              # Show error counts by type
bin/rails recovery:media               # Retry failed media downloads/OCR
bin/rails recovery:articles            # Retry failed article crawls
bin/rails recovery:bundles             # Recompute completeness
bin/rails recovery:unstick             # Reset items stuck in processing
bin/rails recovery:errors              # Show detailed errors
bin/rails recovery:all                 # Run all recovery tasks
```

### S3 / CloudFront

```bash
bin/rails s3:stats                     # Storage statistics
bin/rails s3:verify                    # Test CloudFront configuration
bin/rails s3:sync                      # Instructions for bucket migration
```

## Email Click Tracking

### Backfill LinkClicks → EmailEvent

One-time task to backfill historical `gli.st` clicks into `EmailEvent` for consistent analytics.

```bash
bin/rails email:backfill_clicks            # Dry run (default) — shows what would be created
DRY_RUN=0 bin/rails email:backfill_clicks  # Real run — creates EmailEvent records
FORCE=1 DRY_RUN=0 bin/rails email:backfill_clicks  # Re-run even if backfill records exist
```

Records are tagged with `payload.source = "gli_st_backfill"`. Original `created_at` timestamps are preserved.

## Email (Resend)

### Delivery

Production uses Resend API (`:resend` delivery method). Development uses Resend Robot shim (`resend_robot` gem) — intercepts Resend API calls and stores emails as JSON in `tmp/resend_robot/`. Every sent email auto-opens in the browser. Browse at `/dev/email`, or use `/resend-robot-read` and `/resend-robot-send` skills. `OPEN_EMAILS=0 bin/dev` disables the auto-open.

**Test with real Resend in development:**
```bash
RESEND_IN_DEV=1 bin/dev
```
All emails redirect to `garry@garryslist.org` with subject prefix `dev debug [PORT] -`.

### Webhook Setup (Production)

1. In [Resend dashboard](https://resend.com/webhooks), create webhook:
   - URL: `https://garryslist.org/webhooks/resend`
   - Events: all (`email.sent`, `email.delivered`, `email.opened`, `email.clicked`, `email.bounced`, `email.complained`, `email.delivery_delayed`)
2. Copy signing secret to credentials: `resend.webhook_secret`
3. Enable open tracking and click tracking on the domain in Resend dashboard

### Webhook Testing (Development)

Simulate events with curl (no signature verification in dev):
```bash
# Sent
curl -X POST http://localhost:3000/webhooks/resend \
  -H "Content-Type: application/json" \
  -d '{"type":"email.sent","data":{"to":["EMAIL"],"email_id":"re_test1","subject":"Test","tags":{"mailer":"TestMailer#test"}}}'

# Bounce
curl -X POST http://localhost:3000/webhooks/resend \
  -H "Content-Type: application/json" \
  -d '{"type":"email.bounced","data":{"to":["EMAIL"],"email_id":"re_test2"}}'
```

### Bounce Management

```bash
# Check if an email is bounced
bin/rails runner "puts EmailEvent.bounced?('user@example.com')"

# Clear a bounce (admin can also do this from the UI)
bin/rails runner "EmailEvent.clear_bounce!('user@example.com', cleared_by: 'admin')"

# List all currently bounced emails
bin/rails runner "puts EmailEvent.currently_bounced_emails(User.pluck(:email_address)).to_a"

# Email stats for a user
bin/rails runner "puts EmailEvent.stats_for('user@example.com').inspect"
```

### Credentials Required

```yaml
resend:
  api_key: re_xxxxx                    # Resend API key (used for sending)
  webhook_secret: whsec_xxx            # Production webhook signing secret
  staging_webhook_secret: whsec_xxx    # Staging webhook signing secret
```

## JavaScript Dependencies (Importmap)

Stimulus controllers use Rails importmap (not esbuild). Pinned packages live in `vendor/javascript/`.

| Package | Purpose | Used by |
|---------|---------|---------|
| `autosize` | Auto-growing textareas | `autoresize_controller.js`, `membership_form_controller.js` |
| `choices.js` | Enhanced select dropdowns | Admin UI |

```bash
bin/importmap pin autosize           # Add or update a package
bin/importmap audit                  # Check for vulnerabilities
```

**Important:** `import "package"` in Stimulus controllers requires an importmap pin. Bare module specifiers don't work in the browser without it (they DO work in Vitest/Node, so tests won't catch a missing pin).

## Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `X_API_TIER` | X API tier for rate limiting | `basic`, `pro` |
| `ENRICH_CONTEXT` | Enable thread enrichment in import | `1` |
| `CRAWL_URLS` | Enable URL crawling in import | `1` |
| `REDIS_URL` | Redis connection for cache, IP block counters | `redis://localhost:6379/0` |
| `FORCE` | Skip confirmation prompts | `1` |

## Logs

All logs in `log/twitter_archive/`:

| File | Purpose |
|------|---------|
| `progress.json` | Machine-readable progress (check with `cat`) |
| `stage1_filter.log` | LLM classification results |
| `stage1_import.log` | ContentSource creation |
| `stage3_enrich.log` | Thread enrichment |
| `stage3b_quotes.log` | Quote fetching |
| `import_main.log` | Main orchestration |

### Monitoring Long-Running Tasks

```bash
# Watch progress
tail -f log/twitter_archive/stage3_enrich.log

# Check progress JSON
cat log/twitter_archive/progress.json | jq .

# Check remaining items
bin/rails runner "
puts ContentSource.where(source_type: :tweet)
  .where(\"metadata->>'source' LIKE ?\", 'twitter_archive%')
  .where(conversation_id: nil).count
"
```

## Troubleshooting

### X API Rate Limits

**Symptoms:** Log shows "Rate limited. Waiting Xs for window reset..."

**Cause:** Hit the 15-minute rate limit window.

**Solutions:**
1. Wait it out - the code auto-retries after the reset
2. Upgrade tier (`X_API_TIER=pro`) for higher limits:
   - Free: 15 req/15 min
   - Basic ($100/mo): ~100 req/15 min
   - Pro ($5k/mo): ~900 req/15 min

### Import Crashed Mid-Way

**Recovery:**
1. Check progress: `cat log/twitter_archive/progress.json`
2. Just re-run the task - it's idempotent (skips already-processed items)
3. Check `RECOVERY_NOTES.md` in `log/twitter_archive/` or `data_science/garrys_tweets/`

### Foreign Key Errors on Delete

**Symptoms:** `PG::ForeignKeyViolation` when deleting ContentSource

**Cause:** Related records in ContentBundle, ContentBundleItem, or TweetLink

**Solution:** Delete in order:
```ruby
source = ContentSource.find(id)
ContentBundle.where(root_content_source: source).destroy_all
ContentBundleItem.where(content_source: source).destroy_all
TweetLink.where(tweet: source).or(TweetLink.where(linked_content: source)).destroy_all
source.destroy!
```

### LLM Classification Errors

**Symptoms:** Politics filter returning unexpected results

**Debug:**
```bash
# Test classification on sample tweets
bin/rails "twitter_archive:sample_classify[/path/to/archive,20]"
```

**Tune:** Edit `app/services/politics_filter_service.rb` SYSTEM_PROMPT

### Embeddings Not Generated

**Symptoms:** ContentChunks missing or empty embeddings

**Fix:**
```bash
# Rebuild all missing embeddings
bin/rails rag:sync

# Or re-ingest a single source
bin/rails runner "ContentIngestionService.new(ContentSource.find(ID)).ingest"
```

### RAG Diagnostic Logging (RAG_DEBUG)

When `rag:sync` reports sources as "already queued" but no jobs exist, or sources stay unchunked:

```bash
# Run rag:sync with full diagnostic logging
RAG_DEBUG=1 bin/rails rag:sync
```

**What RAG_DEBUG logs at each level:**

| Component | What it logs |
|-----------|-------------|
| `rag:sync` (Step 3) | SolidQueue BulkJob counts by state (ready/claimed/blocked/finished), sample details for first 5 "already queued" sources |
| `ChunkContentJob` | Source state on entry (worthy, raw_content, chunks, content_hash), which code path taken |
| `ContentIngestionService` | Every decision point: blank content, not worthy, unchanged hash, chunk/embed counts, success/failure |

**Diagnosing "already queued" mystery:**
```bash
# Check if BulkJobs exist at all
bin/rails runner "puts SolidQueue::Job.where(class_name: 'BulkJob').where('arguments LIKE ?', '%ChunkContentJob%').count"

# Check for finished-but-not-purged jobs
bin/rails runner "puts SolidQueue::Job.where(class_name: 'BulkJob').where.not(finished_at: nil).count"

# Check sources with nil content_hash (never successfully processed)
bin/rails runner "puts ContentSource.where(garrylist_worthy: true).where.not(raw_content: [nil, '']).where(content_hash: nil).count"
```

**Error propagation:** `ContentIngestionService#ingest` re-raises errors (doesn't swallow them). This means `ChunkContentJob` will be retried by SolidQueue on failure instead of silently succeeding with no chunks.

**EmbeddingService warnings:** Always-on logging when `embed_batch` returns nil or empty results — these indicate data loss (chunks created without searchable embeddings).

### Bundles Not Building Correctly

**Check relationships:**
```ruby
source = ContentSource.find(id)
puts "conversation_id: #{source.conversation_id}"
puts "parent: #{source.parent_content_source_id}"
puts "relationship: #{source.relationship_type}"
puts "tweet_type: #{source.metadata['tweet_type']}"
```

**Rebuild bundles:**
```bash
# Delete existing and rebuild
bin/rails runner "ContentBundle.destroy_all"
bin/rails twitter_archive:build_bundles
```

## API Costs Reference

| Service | Cost | Notes |
|---------|------|-------|
| Anthropic (Claude) | ~$0.003/classification | Politics filtering |
| OpenAI | ~$0.0001/1K tokens | Embeddings |
| X API Basic | $100/month | 100 req/15 min |
| X API Pro | $5,000/month | 900 req/15 min |
| Firecrawl | ~$0.01/page | URL crawling |

## Health Checks

```bash
# Overall content stats
bin/rails twitter_archive:verify

# Check for orphaned records
bin/rails runner "
puts 'Tweets without bundles: ' + ContentSource.where(source_type: :tweet)
  .where.not(id: ContentBundleItem.select(:content_source_id)).count.to_s
puts 'Chunks without sources: ' + ContentChunk.where.not(
  content_source_id: ContentSource.select(:id)).count.to_s
"
```

## Election Data Sources

> **Full API docs, sync modes, fixtures, and quirks:** See [docs/ELECTION_DATA.md](docs/ELECTION_DATA.md)

Quick ref: `bin/rails election_data:discover`, `bin/rails election_fixtures:check`, `API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb`

- `bin/rails election_data:discover` — Discover election data from all 4 sources (Vote Smart, Ballotpedia, CA SOS, SF Elections). Optional: `YEAR=2028 STATES=CA`.
- `bin/rails election_data:enrich` — Enrich verified candidates/measures with bios and summaries. Optional: `TYPE=bios|summaries|all`, `FORCE=1` to regenerate.
- `bin/rails election_data:deduplicate` — Run post-discovery deduplication on election data. Optional: `ELECTION_ID=57`, `VERBOSE=1`.
- `bin/rails election_data:monitor_changes` — Scan Exa news for candidate withdrawals/new entries in tracked races. Optional: `ELECTION_ID=57`.
- `bin/rails election_data:status` — Show election data counts, API config, discovery status.
- `bin/rails voter_guides:import[ELECTION_ID]` — Scrape voter guide pages for all tracked orgs, extract endorsements, match to candidacies. Orgs need `voter_guide_urls` set.
- `bin/rails voter_guides:import_org[ELECTION_ID,ORG_ID]` — Import endorsements from a single org.
- `bin/rails voter_guides:generate_briefings[ELECTION_ID]` — Generate AI race briefings (summary + org endorsement grid) for verified races. Optional: `FORCE=1` to regenerate fresh briefings.
- `bin/rails ocd_ids:backfill_all` — Backfill OCD IDs for users (from Cicero districts), races, and ballot measures.
- `bin/rails users:backfill_cicero_districts` — Re-lookup Cicero districts for users with coordinates but partial/missing data. Optional: `LIMIT=N`.
