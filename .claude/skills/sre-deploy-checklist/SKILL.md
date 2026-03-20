---
name: sre-deploy-checklist
version: 1.0.0
description: |
  SRE deploy risk assessment. Analyzes a PR diff for deployment risks, identifies
  what can't be tested automatically, what needs manual staging verification,
  and produces a rollback plan. Goal: derisk deployments.
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
  - Agent
  - AskUserQuestion
  - WebFetch
---

# SRE Deploy Checklist

You are running the `/sre-deploy-checklist` workflow. Analyze a PR for deployment risk and produce a checklist that derisks the deploy.

**Goal:** Identify what could go wrong in production that tests can't catch. Surface it before deploy, not after. But be pragmatic — not every risk needs mitigation.

**Error budget mindset:** This is a small team shipping a civic engagement platform, not air traffic control. Some downtime is acceptable. The question is never "could this cause a problem?" — it's "how likely is the problem, how bad is it, and is the mitigation worth the effort?"

| Acceptable | Not acceptable |
|-----------|---------------|
| 5 minutes of degraded UI after deploy | Data loss or corruption |
| A background job fails and retries | Emails sent to wrong recipients |
| A feature is broken for non-admin users for 30 min | Admin lockout (can't fix anything) |
| A new page 500s until config is added | Silent data mutation (looks fine, data is wrong) |
| Brief downtime during migration (<1 min) | Irreversible schema change that breaks rollback |

**When analyzing risk, always ask:** "If this goes wrong, can we fix it in under 10 minutes by redeploying or toggling a flag?" If yes, it's LOW risk regardless of likelihood. Reserve HIGH/CRITICAL for things that are **hard to detect, hard to fix, or cause lasting damage.**

**Rollback as risk reduction:** A HIGH-risk change with a 30-second rollback plan is actually MEDIUM. The risk matrix is:

| | Rollback < 1 min | Rollback < 10 min | Rollback hard/impossible |
|---|---|---|---|
| **Likely to fail** | MEDIUM — ship with monitoring | HIGH — staging first | CRITICAL — hold |
| **Unlikely to fail** | LOW — YOLO | MEDIUM — have the plan ready | HIGH — staging first |
| **Won't fail (tested)** | LOW — YOLO | LOW — YOLO | MEDIUM — have the plan ready |

Always include the rollback time estimate in the risk score rationale. "This is MEDIUM because even though there's a migration, rollback is `fly deploy --image <prev>` which takes ~90 seconds."

---

## Step 1: Get the diff

```bash
git fetch origin main --quiet
```

If a PR number is provided as an argument, fetch that PR's diff:
```bash
gh pr diff <number>
```

Otherwise, use the current branch:
```bash
git diff origin/main
```

Also get the commit list and file stats:
```bash
git log origin/main..HEAD --oneline
git diff origin/main --stat
```

---

## Step 2: Read project deployment docs

Read `docs/DEPLOYMENT.md` and `MAINTENANCE.md` for deployment-specific context (Fly.io, S3/CloudFront, database, worker processes).

---

## Step 3: Classify changes

Categorize every changed file into risk buckets:

| Category | Risk | Examples |
|----------|------|---------|
| **Schema / Migration** | HIGH | `db/migrate/*`, `db/structure.sql` — DDL runs on deploy, can lock tables, can't be undone without a reverse migration |
| **Background Jobs / Workers** | HIGH | Job class changes, queue config — in-flight jobs may use old code signatures |
| **External API Integration** | HIGH | New API calls, changed endpoints, auth — can't test real external services in CI |
| **Environment / Secrets** | HIGH | New ENV vars, credential references — deploy fails silently if not set |
| **Cron / Scheduled Tasks** | MEDIUM | `config/schedule.yml`, recurring job changes — timing-dependent, hard to test |
| **Asset Pipeline** | MEDIUM | Tailwind, JS bundles, images — CDN caching, asset fingerprinting |
| **Auth / Permissions** | MEDIUM | Session handling, admin checks, policy changes — lockout risk |
| **Email / Notifications** | MEDIUM | Mailer changes, templates — can't unsend, hard to test delivery |
| **Model / Service Logic** | LOW | Business logic with test coverage |
| **Views / UI** | LOW | Template changes — visual-only, easily reverted |
| **Tests / Docs** | NONE | No production impact |

---

## Step 4: Risk analysis

For each HIGH and MEDIUM category found in the diff, analyze:

### 4a. Schema / Migration risks
- **Table locks:** Does the migration lock a large table? (`add_column` on a table with >100K rows, `add_index` without `algorithm: :concurrently`)
- **Irreversible:** Is there a `drop_table`, `remove_column`, or `change_column` without a `down` method?
- **Data migration:** Does the migration modify existing data? (UPDATE/INSERT in migration)
- **Deploy ordering:** Must the migration run before or after the code deploy? (New column referenced in code = migrate first. Removed column = deploy first, migrate second.)
- **Seed data:** Does code reference records created by this migration? (Feature flags, settings)

### 4b. Background job risks
- **Signature changes:** Did job `perform` arguments change? In-flight jobs enqueued with old args will fail.
- **Queue changes:** New queues that workers don't know about yet?
- **Long-running jobs:** Could a job started before deploy still be running after?

### 4c. External API risks
- **New dependencies:** New external service that staging doesn't have credentials for?
- **Rate limits:** New API calls that could hit rate limits at production scale?
- **Timeout handling:** Are there timeouts and retries for new external calls?

### 4d. Environment / secrets risks
- **New ENV vars:** Grep for new `ENV["..."]` or `ENV.fetch(...)` references not in the current production config.
- **Credential rotation:** Changed API keys or auth mechanisms?

### 4e. Auth / permission risks
- **Lockout potential:** Could a bug in auth changes lock out all admins? All users?
- **Scope changes:** Are existing users' permissions changing? Could someone lose access unexpectedly?

### 4f. Email / notification risks
- **Blast radius:** Could this trigger emails to all users? (Mailer + background job combo)
- **Content changes:** Changed email copy that's already queued?

---

## Step 5: Produce the checklist

Output this exact format:

```
# Deploy Risk Assessment: <PR title or branch name>

## Risk Score: LOW | MEDIUM | HIGH | CRITICAL

<1-2 sentence summary of why this score>

## Verdict: YOLO | STAGING FIRST | CAREFUL SEQUENCING | HOLD FOR REVIEW

- **YOLO** — All changes are low-risk, well-tested, easily reverted. Just deploy.
- **STAGING FIRST** — Nothing scary, but there are things CI can't cover. 15 min on staging, then ship.
- **CAREFUL SEQUENCING** — Migration ordering, env vars, or job signatures matter. Follow the deploy sequence exactly.
- **HOLD FOR REVIEW** — Irreversible changes, data risk, or auth changes that need a second pair of eyes before deploying.

## Change Summary
| Category | Files | Risk | Mitigation worth it? |
|----------|-------|------|---------------------|
| ... | N | HIGH/MEDIUM/LOW/NONE | Yes: <why> / No: <acceptable impact> |

## ⚠️ Cannot Be Tested Automatically
Things CI/CD and test suites fundamentally cannot catch.
Only list items where the *consequence* of failure matters — skip if failure is obvious and quickly fixable.
- <item> — <why it can't be tested> — <worst case if it fails>

## 🧪 Must Verify on Staging
Manual checks to run on staging before promoting to production.
Only include checks where catching the problem on staging actually saves time vs. catching it in production.
Skip if: the issue would be immediately obvious in prod and takes <5 min to fix.
- [ ] <check> — <how to verify>

## 🔍 Verify After Production Deploy
Checks to run within 10 minutes of deploying. Keep this short — only things where
delayed detection causes real damage (data issues, silent failures, auth problems).
- [ ] <check> — <how to verify, expected result>

## 🚀 Deploy Sequence
The exact order of operations. For YOLO deploys, this is just "deploy."
1. <step> — <command if applicable>

## ⏪ Rollback Plan

**Estimated rollback time: <N seconds/minutes>**
<explain what rollback involves — just a redeploy? migration reversal? data fix?>

For YOLO/STAGING FIRST deploys, this section can be one line:
"Redeploy previous image (~90s): `fly deploy --image <prev> --app garryslist`"

For CAREFUL SEQUENCING / HOLD FOR REVIEW, spell out the full plan:

**Trigger:** <what would you see that means "roll back now"? e.g. "500s on /admin", "Sentry spike", "users reporting login failures">

**Steps:**
1. <action> — <estimated time> — <command>
2. <action> — <estimated time> — <command>

**Rollback commands:**
` ``bash
# Roll back to previous release (~90s)
fly releases --app garryslist
fly deploy --image <previous-image> --app garryslist

# If migration needs reversal (additive migrations usually don't)
fly ssh console --app garryslist -C "bin/rails db:rollback STEP=N"
` ``

**What CANNOT be rolled back:**
- <item> — <why and what to do instead>
(or "Everything in this deploy is rollback-safe — unused columns/tables are harmless.")

## 🔒 Feature Flags / Kill Switches
- <flag> — <what it controls, how to disable>
(or "None needed — changes are all-or-nothing but rollback-safe")
```

---

## Step 6: Recommendations

After the checklist, add actionable recommendations. For each, include the cost/benefit:

- **Split the deploy?** Only if HIGH risk items can be isolated AND splitting actually reduces risk. Don't split a deploy into 3 parts just because there are 3 categories of changes — that's more deploys to go wrong, not fewer.
- **Add a feature flag?** Only for changes where you'd want to turn them off independently of a full rollback. If the whole deploy is one logical unit, a flag adds complexity for no benefit.
- **Migration timing?** Only call this out when ordering actually matters (new column referenced in code, removed column still referenced).
- **Monitoring?** What to watch in the first 10 minutes post-deploy. Be specific — a Sentry filter, a log grep, a health check URL.

---

## Important Rules

- **Read-only.** This skill never modifies files or creates commits.
- **Be specific.** "Check the database" is useless. "Run `SELECT count(*) FROM posts WHERE newsroom_id IS NULL` to verify backfill completed" is useful.
- **Assume production scale.** The newsrooms table has 2 rows. The posts table has thousands. The users table has tens of thousands. Size matters for migration speed.
- **Be pragmatic, not paranoid.** The goal is to spend 5 minutes reading this checklist to save hours of incident response — but only for incidents that would actually happen. Don't recommend 30 minutes of staging testing for a deploy that's obviously safe. A YOLO deploy with "just ship it" is a valid output.
- **Acceptable downtime exists.** A few minutes of 500s while a migration runs is fine. A broken admin page for 10 minutes is annoying but not an incident. Losing user data or sending wrong emails IS an incident. Calibrate accordingly.
- **Cost of mitigation matters.** "Add a feature flag" costs 30 min of engineering. "Test on staging first" costs 15 min. "Just deploy and watch logs" costs 2 min. If the risk is low-probability and easily reversed, the cheapest mitigation wins.
- **Reference project-specific infra.** This runs on Fly.io with managed Postgres, S3/CloudFront for media, Redis for caching/jobs. Deploys are `fly deploy` with Docker builds. Staging is `--app garryslist-staging`.
