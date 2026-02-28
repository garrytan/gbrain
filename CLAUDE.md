# Claude Context for Garry's List

Garry's List is a 501(c)(4) civic engagement platform for the Bay Area and California. Users sign up, apply for membership (multi-step application), get approved by admins, pay via Stripe, and access members-only content.

## Critical Safety Rails

**Fly.io:** `fly.toml` points to **PRODUCTION**. EVERY staging command MUST use `--app garryslist-staging`. Verify `--app` before ANY destructive `fly` command. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

**S3/CloudFront:** All media URLs MUST go through CloudFront — NEVER use `s3_url`, always `public_url` or `cdn_url`. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

**Rake tasks:** THIN ORCHESTRATION ONLY — all business logic MUST live in services with test coverage. See [docs/BATCH_PROCESSING.md](docs/BATCH_PROCESSING.md).

**Prompt/LLM changes — read [docs/EVALS.md](docs/EVALS.md) FIRST if you are modifying ANY of these:**
- `app/services/*_prompt_builder.rb` — all prompt builders
- `app/services/*_generation_service.rb`, `*_writer_service.rb`, `*_designer_service.rb` — LLM generation services
- `app/services/*_evaluator.rb`, `*_scorer.rb`, `*_classifier_service.rb`, `*_analyzer.rb` — LLM scoring/classification
- `app/services/concerns/*voice*.rb`, `*writing*.rb`, `*prompt*.rb`, `*token*.rb` — prompt concerns
- `app/services/chat_tools/*.rb`, `app/services/x_thread_tools/*.rb` — tool definitions
- `config/system_prompts/*.txt` — system prompts
- `test/evals/**/*` — eval tests, runners, judges, fixtures, cases

Prompt changes that skip evals break production writing quality. This has happened before.

## Reference Docs — MANDATORY

**STOP. Before writing code, read the relevant doc below using the Read tool.** These docs contain rules that prevent production bugs. You MUST NOT skip this step — the docs contain mandatory checklists, stubbing patterns, and safety rules that are NOT in this file. Reading the code alone is not enough.

| Doc | Read FIRST when... |
|-----|--------------------|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | ANY work on models, services, controllers, views, or understanding codebase structure |
| [docs/CONTENT_PIPELINE.md](docs/CONTENT_PIPELINE.md) | ANY work on X/Twitter ingestion, content processing, channels, bundles, or RAG |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | ANY `fly` command, S3/CloudFront code, email config, Dockerfile changes, or media URL work |
| [docs/BATCH_PROCESSING.md](docs/BATCH_PROCESSING.md) | ANY rake task, batch job, or long-running background task — includes mandatory logging and thin-task rules |
| [docs/TESTING.md](docs/TESTING.md) | ANY test writing, failure investigation, stubbing, or rake task logic extraction. **Contains critical stubbing rules that prevent production bugs.** |
| [docs/EVALS.md](docs/EVALS.md) | ANY change to prompts, prompt builders, tools, tool definitions, eval fixtures, or eval judges. **Evals are mandatory before PR — contains run commands, caching rules, and baseline comparison workflow.** |
| [MAINTENANCE.md](MAINTENANCE.md) | Running ops commands, queue monitoring, workspace setup, X sync, news scan, recovery, backups |
| [docs/ENVIRONMENT_SETUP.md](docs/ENVIRONMENT_SETUP.md) | Setting up staging, configuring OAuth providers (Google/X/LinkedIn), external API keys, or DNS |
| [docs/ELECTION_DATA.md](docs/ELECTION_DATA.md) | Working on election data, Vote Smart, CA SOS, SF Elections APIs, or election sync |

<!-- Rules and details live in the topic docs. Only add content to CLAUDE.md if it applies to EVERY interaction. -->

## Design System

**Colors (Muted Patriotic):** Slate (700/800) primary, Rose (700/800) accent, Gray scale text

**Logo:** `app/assets/images/logo.png` - Bear with "Garry's List" text, 205x116px display

**Tailwind v4:** CSS-first config in `app/assets/tailwind/application.css`. Arbitrary values require `bin/rails tailwindcss:build`

**Design Preferences:**
- Horizontal rules: subtle/low contrast (fog-dark with opacity)
- Chat citations: plain gray superscripts, no link colors
- Chat fonts: 14px homepage widget, 16px /chat page
- Nav links: all same color (earth)
- Avoid boxes/cards, prefer open layouts
- Left-align text (center alignment rare)
- Body text: 14px mobile, 16px desktop

**Visual Hierarchy (least -> most emphasis):**
1. Spacing & grouping first (20-30px between logical areas)
2. Horizontal rules if grouping alone isn't enough
3. Boxes (borders) for contained sections
4. Boxes with shading for strong emphasis / CTA
5. Inverted colors (dark bg, white text) for maximum emphasis

Avoid unnecessary boxes - use spacing and contrast first.

**Admin Panels:** Minimal or no truncation — especially for titles, links, and descriptive text. Admins need to see full content. Prefer wrapping over truncation.

**Mobile Responsive:**
- All layouts are mobile-first with sm/md/lg breakpoints
- Navigation uses hamburger menu on mobile (`sidebar_controller.js`)
- Chat/Admin sidebars slide in as drawers on mobile
- Admin tables switch to card layout on mobile

## Working Style with Garry

### Communication
- **Just do it** - Don't explain, execute. Garry will interrupt if wrong.
- **No over-confirmation** - Don't ask "should I proceed?"
- **Be direct** - Skip preamble and caveats.
- **Explain during long waits** - When running long commands or doing multi-step debugging, output your reasoning: what theories you have, what you're checking, what you expect to find. Don't go silent for extended periods.
- **PR link in every response** - When there's an active open PR for the current branch, end every response with the PR URL so Garry can click through without asking.

### Logging Preferences
- **No truncation** - Never truncate log output. Show full prompts, responses, and data.
- **EVAL_VERBOSE=1** - When verbose is enabled, output complete inputs and outputs.

### Git Branches
**NEVER rename, delete, or create branches without explicit user approval.** Especially when catching up to main — rebase onto main, do NOT rename the branch. Branch names are chosen deliberately; changing them breaks Conductor workspace tracking and PR references.

### Git Commits
**NEVER commit or push without explicit user approval.** Always ask first, even if the user previously said "commit and push" in an earlier message. Each commit/push requires fresh confirmation.

**Bisectable commits (MANDATORY):** Always break changes into small, logical commits that work with `git bisect`. This helps LLMs learn what happened and makes debugging easier.
- Each commit = one coherent change (not one file — one logical unit)
- A service and its test go in the same commit. A controller, its views, and test go together.
- Commit order: infrastructure (migrations, config) -> models/services -> controllers/views -> VERSION + CHANGELOG last
- Each commit must be independently valid — no broken imports or missing dependencies
- If the total diff is small (< 50 lines across < 4 files), a single commit is fine

When a changeset exceeds 10 files, propose 2-4 logical commit boundaries before staging.

**Pre-commit checklist (MANDATORY):**
1. Verify work (run tests or user confirmed)
2. Update docs (CLAUDE.md, TODOS.md if relevant)
3. Update VERSION + CHANGELOG together
4. THEN ask "Ready to commit and push?" — WAIT for explicit "yes"

**All tests must pass before PR (MANDATORY):** Do NOT create a PR unless ALL of these pass:
- `bin/test-lane` (Rails unit/integration tests)
- `npm run test` (Vitest/React tests)
- `bin/e2e` (Playwright E2E tests — signup, magic link, application flow)
- `EVAL_VERBOSE=1 bin/test-lane --eval test/evals/<suite>.rb` (FULL run of all relevant eval suites — not a subset)
- `API_SMOKE=1 bin/test-lane test/smoke/` (smoke tests, if applicable)

**Full eval run = non-negotiable before PR.** Partial eval runs (e.g. single test case) are fine during development, but the final validation before committing MUST be a full eval suite run. The S3 filename includes pass/total counts (e.g. `19of19`) so partial runs are obvious.

**Versioning (4-digit):** MICRO (trivial), PATCH (~100 LOC), MINOR (major features), MAJOR (milestones)

### Database
- NEVER ad-hoc `rails runner` to modify data - use migrations or rake tasks
- Seed data for new features (setting defaults, configuring known records) goes IN the migration that adds the column, not as a separate runner command
- Read-only queries OK (SELECT, .count), no UPDATE/DELETE
- Tests over console experiments
- Setup instructions must be `bin/rails db:migrate` — no manual steps

**structure.sql must match prod.** A dev can accidentally commit a bad structure.sql if their local DB has vestigial columns from reverted PRs or undeployed migrations (e.g., dev adds a column, merges, then reverts the PR but the migration remains on main). If you notice `db/structure.sql` diverges from prod after a prod DB restore, flag it to Garry — the fix is a new migration to drop the orphaned columns, then commit the updated structure.sql. On your feature branch, `git checkout -- db/structure.sql` to silence noise from local DB restores.

### Workspaces & Database
> **Full setup docs:** See [MAINTENANCE.md](MAINTENANCE.md#workspace-management)

Quick ref: `bin/setup-workspace`, `CONFIRM_RESTORE=1 bin/rails "db:backup:restore[latest,prod]" 2>&1`, `bin/rails db:prod:start`

**For Claude (prod DB):** Track proxy state across session. Check `tmp/pids/prod_db_proxy.pid` for state. If proxy not running, ask user to run `bin/rails db:prod:start`. Once confirmed running, use `PROD_DB=1 bin/rails runner "..."` freely without re-checking. Safety: read-only queries only.

### Planning
- At END of plan, ask "Is this over-engineered?" - give chance to simplify
- **Plan mode = investigation mode** - Plan mode only prevents writing code to the workspace. Prod DB queries (read-only via tunnel), browser checks, and deep exploration are all fair game — do the investigation IN plan mode, then use the plan file to capture findings and any code changes needed.

### UX Preferences
- **Stay in context** - After actions (delete, approve, reject), redirect back to where user was. Use `redirect_back fallback_location:` or pass page/context params.
- **Loading states for ALL server actions** - Every button/link that triggers a server roundtrip MUST:
  1. Show a loading spinner or disabled state immediately on click
  2. Disable the button to prevent double-submission
  3. Show success/failure feedback when the response arrives (toast, status change, etc.)
  4. For async/background jobs: poll or use Turbo Streams to show progress and final outcome
  - This applies to: form submissions, approve/reject buttons, regenerate actions, send actions, delete actions — anything that hits the server
  - Use optimistic UI where appropriate (update UI immediately, revert on failure)
  - Never leave the user wondering "did it work?" — always confirm the outcome

### Rate Limits & External APIs
- **Don't just accept constraints** - Upgrade tiers if math makes sense ($5k for 50 hours saved)
- **Smart retry logic** - Exponential backoff for transient errors, wait for actual reset time when rate limited
- **Calculate time estimates** - Before batch jobs, estimate total time so Garry can decide if worth it

### Code Preferences
- **Staged pipelines** - Break imports into stages (filter -> import -> enrich -> crawl -> bundle) that run independently
- **Standalone tasks** - Each stage has own rake task for re-running without repeating earlier stages
- **Progress persistence** - Write progress to JSON so crashed jobs can report what completed
- **No inline progress with `\r`** - Use regular `puts` so each line is visible in logs

### Debugging
- **Listen to Garry's hypotheses first** - he knows this codebase
- **Instrument early, theorize late** - add debug logging before reading gem source
- **Check simple stuff first** - config, env vars, typos

### Task & Documentation Management

**TODOS.md Priority System:**
- **P0: Blocking** - Cannot ship without this. Drop everything.
- **P1: Should do** - Important for quality. Do before other work.
- **P2: Must do before launch** - Required, but can sequence after P0/P1.
- **P3: Nice to have** - Would be good, but won't block launch.

**TODOS.md Conventions:**
- Add new tasks under appropriate priority section
- Move completed tasks to "## Completed" with version tag
- Keep descriptions concise (1-2 lines max)

**docs/ Directory:**
- Use `docs/` for long-range plans and design documents
- Active plans stay in `docs/` root
- Completed/superseded plans move to `docs/archived/`

**Plan Files (~/.claude/plans/):**
- SESSION plans - temporary working docs
- Promote important plans to `docs/` if they have lasting value

### Bash Guidelines

**Avoid output buffering issues:**
- DO NOT pipe through `head`, `tail`, `less`, `more`
- DO NOT use `| head -n X` or `| tail -n X`
- Let commands complete fully, or use command-specific flags
- For log monitoring, read files directly

**When checking output:**
- Run commands without pipes when possible
- Use command flags (`git log -n 10` not `git log | head -10`)
- Avoid chained pipes that buffer indefinitely

## Test Commands

**Writing or modifying tests?** Read [docs/TESTING.md](docs/TESTING.md) FIRST — it has stubbing rules that prevent production bugs.
**Changing prompts or prompt builders?** STOP — read [docs/EVALS.md](docs/EVALS.md) FIRST. Contains mandatory eval workflow, run commands, and baseline comparison steps. Do not skip this.

| Command | What it runs |
|---------|--------------|
| `bin/test-lane` | Rails tests in a claimed DB lane |
| `bin/test-lane --eval test/evals/<suite>.rb` | Eval tests in a claimed DB lane |
| `npm run test` | React/Vitest tests |
| `bin/e2e` | Playwright E2E tests (browser-level flows) |
| `API_SMOKE=1 bin/test-lane test/smoke/` | Smoke tests (real external API calls) |

**Garry's shorthand:**
- **"run regular"** = `bin/test-lane` + `npm run test` + `bin/e2e`
- **"run evals"** = `bin/test-lane --eval test/evals/<suite>.rb`
- **"run smoke"** = `API_SMOKE=1 bin/test-lane test/smoke/`
- **"run all"** = all of the above (use 2 lanes for rails + evals simultaneously)
