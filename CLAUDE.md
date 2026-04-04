# Claude Context for Garry's List

Garry's List is a 501(c)(4) civic engagement platform for the Bay Area and California. Users sign up, apply for membership (multi-step application), get approved by admins, pay via Stripe, and access members-only content.

**Session mode:** At session start, check if `.context/LONG_MODE` exists. If so, read it and operate in Long Mode for this session (see [### Long Mode](#long-mode) below).

## Critical Safety Rails

**Fly.io:** `fly.toml` points to **PRODUCTION**. EVERY staging command MUST use `--app garryslist-staging`. Verify `--app` before ANY destructive `fly` command. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). **To deploy to staging, use `bin/deploy-staging`** (uses `fly.staging.toml` which sets `RAILS_ENV=staging`). NEVER use bare `fly deploy --app garryslist-staging` — it uses `fly.toml` which has `RAILS_ENV=production` and will break staging.

**S3/CloudFront:** All media URLs MUST go through CloudFront — NEVER use `s3_url`, always `public_url` or `cdn_url`. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

**Rake tasks:** THIN ORCHESTRATION ONLY — all business logic MUST live in services with test coverage. See [docs/BATCH_PROCESSING.md](docs/BATCH_PROCESSING.md).

**Job Backend:** SolidQueue (NOT Sidekiq). See [MAINTENANCE.md](MAINTENANCE.md#queue-monitoring) for queue commands.

**structure.sql — READ THE DIFF before discarding. Three production incidents (PRs #404, #472, #558).** If the branch has migrations (`ls db/migrate/`), read `git diff db/structure.sql`. New tables, columns, indexes, or schema_migrations entries = REAL changes from your migrations — commit them. Cosmetic-only diffs (array cast syntax, whitespace) on a branch with migrations usually means an earlier commit forgot to include the file — regenerate with `bin/rails db:migrate`. See the full decision tree in the Database section below.

**NEVER take destructive actions without explicit confirmation.** Do NOT kill processes, mark jobs as failed, delete records, or mutate running system state without first describing the action and getting an explicit "yes" from Garry in text. This includes: `kill`, `pkill`, updating job statuses via `rails runner`, clearing queues, and any action that stops or alters running work. Always use AskUserQuestion or a text prompt to confirm — NEVER assume permission from prior context.

**Prompt/LLM changes — read [docs/EVALS.md](docs/EVALS.md) FIRST if you are modifying ANY of these:**
- `app/services/*_prompt_builder.rb` — all prompt builders
- `app/services/*_generation_service.rb`, `*_writer_service.rb`, `*_designer_service.rb` — LLM generation services
- `app/services/*_evaluator.rb`, `*_scorer.rb`, `*_classifier_service.rb`, `*_analyzer.rb` — LLM scoring/classification
- `app/services/concerns/*voice*.rb`, `*writing*.rb`, `*prompt*.rb`, `*token*.rb` — prompt concerns
- `app/services/chat_tools/*.rb`, `app/services/x_thread_tools/*.rb`, `app/services/post_writer_tools/*.rb` — tool definitions
- `config/system_prompts/*.txt` — system prompts
- `test/evals/**/*` — eval tests, runners, judges, fixtures, cases

Prompt changes that skip evals break production writing quality. This has happened before.

**After running evals — read the "MANDATORY: Eval Analysis Workflow" section in [docs/EVALS.md](docs/EVALS.md).** Every eval run requires a fulsome analysis: input/output diff, per-case score comparison, rating, and next steps. Never just report pass/fail counts.

**NEVER upload images, screenshots, code, or any data to third-party services** (imgur, freeimage.host, pastebin, gist.github.com, etc.). This repo is private. Screenshots may contain user data, internal URLs, or proprietary UI. If images need to be shared in a PR, tell the user to drag-drop them via the GitHub web interface — that's the only approved method.

## Reference Docs — MANDATORY

**STOP. Before writing code, read the relevant doc below using the Read tool.** These docs contain rules that prevent production bugs. You MUST NOT skip this step — the docs contain mandatory checklists, stubbing patterns, and safety rules that are NOT in this file. Reading the code alone is not enough.

| Doc | Read FIRST when... |
|-----|--------------------|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | ANY work on models, services, controllers, views, or understanding codebase structure |
| [docs/DATA.md](docs/DATA.md) | Adding columns, tables, or storage decisions (arrays vs join tables, JSONB, Redis) |
| [docs/CONTENT_PIPELINE.md](docs/CONTENT_PIPELINE.md) | ANY work on X/Twitter ingestion, content processing, channels, bundles, or RAG |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | ANY `fly` command, S3/CloudFront code, email config, Dockerfile changes, or media URL work |
| [docs/BATCH_PROCESSING.md](docs/BATCH_PROCESSING.md) | ANY rake task, batch job, or long-running background task — includes mandatory logging and thin-task rules |
| [docs/TESTING.md](docs/TESTING.md) | ANY test writing, failure investigation, stubbing, or rake task logic extraction. **Contains critical stubbing rules that prevent production bugs.** |
| [docs/EVALS.md](docs/EVALS.md) | ANY change to prompts, prompt builders, tools, tool definitions, eval fixtures, or eval judges. **Evals are mandatory before PR — contains run commands, caching rules, baseline comparison workflow, AND the mandatory post-run analysis workflow (input/output diff, score comparison, rating, next steps).** |
| [docs/OUTLETS.md](docs/OUTLETS.md) | ANY work on outlets, multi-site views, outlet-specific features, or outlet testing. **Contains outlet module interface, view resolution, dev switching, and test patterns.** |
| [MAINTENANCE.md](MAINTENANCE.md) | Running ops commands, queue monitoring, cron jobs, Sentry/error tracking, Redis, IP blocking, device fingerprinting, email (digests/welcome/delivery/bounces), workspace setup, X sync, news scan, recovery, backups, health checks, troubleshooting, API costs, logs, RAG/embeddings, block list |
| [docs/ENVIRONMENT_SETUP.md](docs/ENVIRONMENT_SETUP.md) | Setting up staging, configuring OAuth providers (Google/X/LinkedIn), external API keys, or DNS |
| [docs/SECURITY.md](docs/SECURITY.md) | ANY work on auth, permissions, role checks, newsroom scoping, or `permit` declarations. **Controllers MUST have auth tests for every action — contains mandatory test patterns.** |
| [docs/ELECTION_DATA.md](docs/ELECTION_DATA.md) | Working on election data, Vote Smart, CA SOS, SF Elections APIs, or election sync |
| [docs/RAG_LIFECYCLE.md](docs/RAG_LIFECYCLE.md) | ANY work on embeddings, vector search, content chunking, RAG sync, `ContentChunk`, `ContentIngestionService`, search relevance, or debugging "why doesn't this content appear in search." Covers the full lifecycle: sync → chunk → embed → search → dedup. |
| [docs/MCP.md](docs/MCP.md) | ANY work on MCP server, `.mcp.json`, `mcp_proxy.rb`, MCP tools, MCP prompts, `/writer-chat` skill, `$D serve` feedback loops, or connecting Claude Desktop/ChatGPT. Contains full architecture, auth, environment switching, and skill-building guide. |
| [docs/human/WRITER_CHAT_AND_WORKSHOP.md](docs/human/WRITER_CHAT_AND_WORKSHOP.md) | Using `/writer-chat` and `/writer-workshop` to edit posts. Fact-check flow, edit plan flow, AI slop detection, source auditing, publish-readiness scoring. Human-facing guide with examples. |
| [docs/designs/CLI.md](docs/designs/CLI.md) | ANY work on `bin/gl`, `Gl::ToolRunner`, `Gl::HttpClient`, `Api::ToolsController`, admin investigations, journalist corpus building, or running tools against production/staging. Contains architecture, investigation workflows, tool patterns, and the HTTP API design. |
| [docs/designs/NEWS_BIAS_V2.md](docs/designs/NEWS_BIAS_V2.md) | ANY work on journalist investigations, bias analysis, article diarization, source network analysis, writer fingerprinting, `/journo-extract-all`, `/journo-audit`, or the `Investigation` model. Contains the full investigation pipeline design. |
| [docs/STORIES_V1.md](docs/STORIES_V1.md) | ANY work on Stories, story-targeted scanning, `NewsScanCluster`, story assignment, or the Channel → Story → Post hierarchy. Contains the related bundles design and story finder architecture. |
| [docs/RACES_AND_CAMPAIGNS.md](docs/RACES_AND_CAMPAIGNS.md) | Deep election domain work: candidate data sources (VoteSmart, BallotReady, Ballotpedia), endorsement workflows, personalized ballots, OCD ID matching, or enrichment pipelines. Read after ELECTION_DATA.md for deeper context. |
| [docs/schema/index.md](docs/schema/index.md) | ANY data query, SQL writing, schema exploration, model relationship questions, scope/query building, JOIN construction, JSONB column access, status/enum value lookup, understanding what a column means, debugging "wrong data" issues, or building new queries. Read the index, then the relevant domain file. Also use `bin/gl schema <Model>` for deep single-model context with annotations, status lifecycles, quirks, and non-standard FK explanations. **Suggest `/data` skill when user asks data questions. Suggest `/schema-update` after migrations.** |

<!-- Rules and details live in the topic docs. Only add content to CLAUDE.md if it applies to EVERY interaction. -->

## Design System

**Read [DESIGN.md](DESIGN.md) before making any visual or UI decisions.** All fonts, colors, spacing, border radius, motion, and component patterns are defined there. Do not deviate without explicit user approval.

**Quick reference (details in DESIGN.md):**
- **Palette:** Golden Gate Bridge — bridge (#B04A32), earth (#2F2C27–#6B6355), fog (#E2DFDA), water (#9E9A94)
- **Fonts:** Fraunces (display), Source Sans 3 (body). Google Fonts CDN.
- **Tailwind v4:** CSS-first config in `app/assets/tailwind/application.css`. Arbitrary values require `bin/rails tailwindcss:build`
- **Logo:** `app/assets/images/logo.png` — Bear with "Garry's List" text, 205x116px display

**Design Preferences (behavioral rules — not in DESIGN.md):**
- Horizontal rules: subtle/low contrast (fog-dark with opacity)
- Chat citations: plain gray superscripts, no link colors
- Chat fonts: 14px homepage widget, 16px /chat page
- Nav links: all same color (earth)
- Avoid boxes/cards, prefer open layouts
- Left-align text (center alignment rare)
- Body text: 14px mobile, 16px desktop
- Editable textareas: always `bg-white` (not transparent/inherited background)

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
- Commit order: infrastructure (migrations, config) -> models/services -> controllers/views
- Each commit must be independently valid — no broken imports or missing dependencies
- If the total diff is small (< 50 lines across < 4 files), a single commit is fine

When a changeset exceeds 10 files, propose 2-4 logical commit boundaries before staging.

**Pre-commit checklist (MANDATORY):**
1. Verify work (run tests or user confirmed)
2. Update docs (CLAUDE.md, TODOS.md if relevant)
3. THEN ask "Ready to commit and push?" — WAIT for explicit "yes"

**VERSION + CHANGELOG:** Do NOT manually bump VERSION or update CHANGELOG during normal commits. These are handled by `/ship` (auto-bumps + generates CHANGELOG) and `/document-release` (polishes voice + cross-references docs). Only update VERSION/CHANGELOG manually if explicitly asked.

**All tests must pass before PR (MANDATORY):** Do NOT create a PR unless ALL of these pass:
- `bin/test-lane` (Rails unit/integration tests)
- `npm run test` (Vitest/React tests)
- `bin/e2e` (Playwright E2E tests — signup, magic link, application flow)
- `EVAL_VERBOSE=1 bin/test-lane --eval test/evals/<suite>.rb` (FULL run of all relevant eval suites — not a subset)
- `API_SMOKE=1 bin/test-lane test/smoke/` (smoke tests, if applicable)

**Full eval run = non-negotiable before PR.** Partial eval runs (e.g. single test case) are fine during development, but the final validation before committing MUST be a full eval suite run. The S3 filename includes pass/total counts (e.g. `19of19`) so partial runs are obvious.

**Versioning (4-digit):** MICRO (trivial), PATCH (~100 LOC), MINOR (major features), MAJOR (milestones). Handled by `/ship` and `/document-release` — don't bump manually.

### Database

**Schema intelligence:** Every AR model has `== Data Documentation ==` annotations (status lifecycles, JSONB schemas, quirks, non-standard FKs). Before writing SQL, JOINs, scopes, or queries:
1. Read `docs/schema/index.md` → find the relevant domain doc
2. Use `bin/gl schema <Model>` for deep single-model context
3. Check `docs/schema/HOW_DATA_WORKS.md` for conceptual understanding
4. **Proactively suggest `/data` when user asks data questions** ("how many...", "show me...", "what's the rate...")
5. **Proactively suggest `/schema-update` after migrations** or when `bin/test-lane test/docs/schema_annotation_test.rb` fails

- NEVER ad-hoc `rails runner` to modify data - use migrations or rake tasks
- Seed data for new features (setting defaults, configuring known records) goes IN the migration that adds the column, not as a separate runner command
- **If code references a record by key (FeatureFlag, Setting, config row), a migration MUST create that record.** Never rely on manual DB inserts for records that code depends on. This burned us: 10K LOC of conversational onboarding shipped without the `conversational_onboarding` feature flag in any migration — it only existed in the dev DB. The entire feature was dead on deploy.
- Read-only queries OK (SELECT, .count), no UPDATE/DELETE
- Tests over console experiments
- Setup instructions must be `bin/rails db:migrate` — no manual steps

**structure.sql decision tree — MANDATORY before ANY `git checkout` of this file:**

⚠️ **THIS HAS BROKEN PRODUCTION THREE TIMES.** Do not skim this. Do not skip the first check.

```
structure.sql has uncommitted changes. What do I do?

  STEP 1 (ALWAYS DO THIS FIRST — no exceptions):
  │
  │   Run: ls db/migrate/
  │   Are there migration files on this branch?
  │
  ├─ YES → Read the diff. Classify the changes:
  │   │
  │   │   FUNCTIONAL CHANGES (MUST commit — these are your schema):
  │   │   - CREATE TABLE / DROP TABLE
  │   │   - ADD COLUMN / DROP COLUMN / ALTER COLUMN
  │   │   - CREATE INDEX / DROP INDEX
  │   │   - New entries in schema_migrations (INSERT INTO)
  │   │   - Foreign key additions/removals
  │   │   - Sequence additions (CREATE SEQUENCE)
  │   │
  │   │   COSMETIC CHANGES (safe to ignore, but harmless to include):
  │   │   - Array cast syntax: ARRAY['x'::varchar]::text[] vs ARRAY[('x'::varchar)::text]
  │   │   - Whitespace / line reordering within existing definitions
  │   │   - Comment changes (-- Name: ...)
  │   │
  │   │   If the diff has ANY functional changes → COMMIT THE WHOLE FILE.
  │   │   Don't try to cherry-pick — structure.sql is generated, commit it all.
  │   │   Cosmetic noise mixed in with real changes is NOT a reason to discard.
  │   │
  │   │   If the diff is ONLY cosmetic (no new columns/tables/indexes) →
  │   │   This means an earlier commit forgot to include structure.sql.
  │   │   Run `bin/rails db:migrate` to regenerate from scratch, then commit.
  │   │   If the regenerated file has no diff, safe to discard.
  │   │
  │   │   Incident history:
  │   │   - PR #404: structure.sql discarded after rebase, CI failed
  │   │   - PR #472: voice_guide column drop was silently reverted
  │   │   - PR #558: dedup schema discarded because cosmetic diffs were mixed in
  │   │
  ├─ NO migrations on this branch:
  │   │
  │   ├─ Changes from a local DB restore (e.g., prod backup)?
  │   │   YES → Safe to discard: `git checkout -- db/structure.sql`
  │   │
  │   └─ Not from a restore?
  │       → Investigate. Run `git diff db/structure.sql` and understand every line.
  │         Flag to Garry if unclear.
```

**How to read the diff — it's obvious if you look:**
- `+CREATE TABLE public.bundle_merge_groups` → new table from your migration. **REAL.**
- `+    merged_into_id bigint` → new column from your migration. **REAL.**
- `-ARRAY['sent'::character varying]` / `+ARRAY[('sent'::character varying)::text]` → Postgres version syntax. **COSMETIC.**
- If you see REAL changes, commit. If you only see cosmetic, investigate why (usually a prior commit forgot to include structure.sql — regenerate with `bin/rails db:migrate`).

**Rebase structure.sql rule:** `structure.sql` is a generated file — never hand-merge it. On conflict: `git checkout origin/main -- db/structure.sql`, then **always** run `bin/rails db:migrate` to regenerate it from the actual DB with all migrations (main's + branch's) applied. Commit the result. Skipping the migrate step causes CI to fail with "Migrations are pending." (This caused a production-impacting miss on PR #404.)

### Workspaces & Database
> **Full setup docs:** See [MAINTENANCE.md](MAINTENANCE.md#workspace-management)

Quick ref: `bin/setup-workspace`, `CONFIRM_RESTORE=1 bin/rails "db:backup:restore[latest,prod]" 2>&1`, `bin/rails db:prod:start`

**For Claude (prod DB):** Track proxy state across session. Check `~/.garryslist/prod_db/proxy.pid` for state. If proxy not running, ask user to run `bin/rails db:prod:start`. Once confirmed running, use `PROD_DB=1 bin/rails runner "..."` freely without re-checking. Safety: read-only queries only.

### Planning
- At END of plan, ask "Is this over-engineered?" - give chance to simplify
- **Plan mode = investigation mode** - Plan mode only prevents writing code to the workspace. Prod DB queries (read-only via tunnel), browser checks, and deep exploration are all fair game — do the investigation IN plan mode, then use the plan file to capture findings and any code changes needed.

### Long Mode

Long Mode is for when Garry wants Claude to work autonomously on bigger features with minimal intervention. Think: delegating to a trusted senior engineer who works independently for hours and comes back with a complete, tested, documented PR.

**Activation:** Say "GO LONG MODE" (or "LONG MODE", "go long").
- Claude creates `.context/LONG_MODE` with the task description + timestamp
- At session start, if `.context/LONG_MODE` exists, Claude reads it and resumes Long Mode automatically
- Deactivated by "SHORT MODE" / "STOP" / PR merge (NOT PR creation — stays active through review cycle)
- On deactivation, Claude deletes `.context/LONG_MODE` and archives `.context/long_mode_decisions.md`

**Safety rails that are NEVER relaxed, even in Long Mode:**
- Fly.io production protection (verify `--app` before destructive commands)
- S3/CloudFront URL rules (always `public_url` or `cdn_url`)
- Database mutation protection (no ad-hoc `rails runner` to modify data)
- Mandatory doc reading before coding (docs/TESTING.md, docs/EVALS.md, etc.)
- All tests must pass before PR (all 5 suites: test-lane, npm test, e2e, evals, smoke)
- Full eval suite for prompt changes (not partial runs)
- Never rename or delete branches
- Thin rake task pattern (business logic in services)
- structure.sql must match prod

**Approval gates that become autonomous in Long Mode:**

| Gate | Default Mode | Long Mode |
|------|-------------|-----------|
| Commit | Ask every time | Commit autonomously, log to decision log |
| Push | Ask every time | Push after tests pass |
| Branch creation | Ask first | Create `$GITHUB_USERNAME/<slug>` autonomously (never rename/delete) |
| Changeset >10 files | Propose boundaries, wait | Decide boundaries autonomously, log rationale |
| Pre-commit step 3 | "Ready to commit?" — WAIT | Skip the wait; still do steps 1-2 (verify, docs) |
| "Is this over-engineered?" | Ask at plan end | Self-evaluate, log the assessment |
| Scope expansion | Check with Garry | Auto-expand if needed, log it |

**Decision log** — write to `.context/long_mode_decisions.md`:
- Architecture decisions with options considered + rationale
- Scope expansions beyond original request (what was added and why)
- Commit boundary rationale (when >10 files)
- Test result summaries
- Assumptions made
- Checkpoint entries (timestamped)
- Persist until PR merge; append on resume (don't overwrite)
- Embed full decision log in PR description

**Hard blockers (ALWAYS stop and ask, even in Long Mode):**
- **Ambiguity about WHAT to build** — heuristic: if the request could reasonably produce two features with different user-visible behavior, stop and clarify. Example: "improve the admin dashboard" is ambiguous (perf? UI? new features?). "Add notification preferences to user settings" is clear.
- **Irreversible prod actions** — fly commands, destructive migrations (dropping columns/tables)
- **External API cost >$50** — confirm before kicking off expensive batch jobs
- **Breaking changes to user-visible behavior** not explicitly in scope
- **Security decisions** — new auth endpoints, permission changes, data exposure
- **Tests failing 3+ times on same issue** — architecture may be wrong, stop and discuss

**Scope expansion rules:**
- **Auto-expand (log it, keep going):** missing dependencies (models, migrations, routes, views), test fixtures, service extraction, doc updates, bug fixes <20 LOC
- **Stop and ask:** scope >2x original LOC estimate, prompt/eval changes, new external API integrations, auth/permission changes

**Autonomous workflow:**
1. Code the feature
2. Run all test suites (`bin/test-lane` + `npm run test` + `bin/e2e` + evals if applicable)
3. If pass: break into bisectable commits, commit, push, create PR
4. If fail: fix + retry (up to 3 attempts, then stop and ask)
5. PR body includes decision log + test results + commit summary

**Three natural checkpoints (inform + log, don't gate):**
1. After planning: "Building X. Starting now." → write to decision log
2. After tests pass: "All tests pass. Creating commits and pushing." → write to decision log
3. After PR creation: "PR ready: [URL]. Decision log summary: [highlights]." → write to decision log

**Session history logging:**
At Long Mode deactivation (merge, SHORT MODE, or STOP):
1. Write comprehensive session JSON to `~/.claude/long_mode_history/long-mode-{username}-{date}-{branch}.json`
2. Upload to S3 via `bin/rails runner "LongModeSessionStorage.upload('/path/to/file.json')"`
3. JSON includes: session metadata, all decisions with reasoning, checkpoints, test results, commits, PR info, file change stats, duration
4. Log the S3 URL for reference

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

**Ruby style: classes encapsulate state, compose via dependency injection.** POODR is the style guide. Code should work in web apps, CLI tools, rake tasks, and other contexts.

- **Domain-appropriate naming** — service objects should use domain language, not generic patterns. Name the class for what it represents (`UserAuditedDeletion`, `AccountMerge`, `PostPublisher`) and the method for what it does (`.destroy`, `.merge`, `.publish`). Avoid `FooService#call` — it obscures the domain. `UserAuditedDeletion.new(user, deleted_by:, reason:).destroy` reads like English and makes the action clear. See [beautifulruby.com/code/service-objects](https://beautifulruby.com/code/service-objects).
- **Classes encapsulate state** — a class exists to hold configuration, collaborators, or runtime data. If it has zero state (`class << self` with only class methods), make it a module instead.
- **Compose classes** — pass collaborators in the constructor. `MyService.new(logger:, client:)` not `SomeService.new` hardcoded inside methods. This makes classes testable and reusable in different contexts.
- **Singletons are fine when simple** — an instance assigned to a class variable (`self.instance = new(...)`) or a module with `extend self` are both OK. Avoid elaborate singleton patterns or global mutable state.
- **≤4 parameters** — beyond that, use a parameter object or break the method into smaller pieces
- **Polymorphism over case statements** — if 3+ methods switch on the same type symbol, put the behavior on the objects themselves
- **Concerns for shared model behavior** — e.g., `MultiSourceEnrichable` for the "backfill blanks + merge data_sources" pattern shared across models
- **Models are for data, not business logic** — Models handle validations, relationships, scopes, and data-oriented methods. Conversely, data rules (when a field can be written, what values are valid, default values) MUST live on models — not in controllers or services. Controllers handle HTTP concerns only: unpacking params, calling models/services, rendering responses. Business logic (job enqueuing, side effects, multi-step workflows) belongs in `app/services`. Don't use `after_commit` callbacks to silently enqueue jobs on status changes — it makes side effects invisible at the call site. New code should trigger jobs explicitly where the transition happens.
- **No threads in application code** — use sequential calls, separate jobs, or `ActiveJob::Continuable` (Rails 8.1). See [docs/BATCH_PROCESSING.md](docs/BATCH_PROCESSING.md).
- **Staged pipelines** - Break imports into stages (filter -> import -> enrich -> crawl -> bundle) that run independently
- **Standalone tasks** - Each stage has own rake task for re-running without repeating earlier stages
- **Progress persistence** - Write progress to JSON so crashed jobs can report what completed
- **No inline progress with `\r`** - Use regular `puts` so each line is visible in logs

### Bug Fixes
**Use `/bugfix` for all bug fixes.** Bugs are untested behavior — the skill enforces a red-green cycle: failing test first, then fix, then green. Never skip straight to the fix.

### Verifying UI Changes
**After any change to views, React components, CSS, or controller rendering — use `/browse` to verify visually.** Navigate to the affected page, take a screenshot, and confirm it looks right before committing. Don't just commit and declare "done" without looking. This catches rendering bugs (raw markdown instead of HTML, broken layouts, missing data) that tests alone won't surface.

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

**Background task output persistence:** When running long commands (test suites, evals, builds) in the background, ALWAYS use `script -q` to force unbuffered PTY output. Ruby and Python block-buffer stdout when it's not a TTY — pipes and redirects (`> file 2>&1`, `| tee`) will eat the test summary line and make `grep "Finished"` fail even after the process exits.
```bash
# CORRECT — unbuffered, greppable output:
script -q tmp/last_rails_test.log bin/test-lane
script -q tmp/last_npm_test.log npm run test

# WRONG — output gets block-buffered, summary line lost:
bin/test-lane 2>&1 | tee tmp/last_rails_test.log    # ← NEVER DO THIS
bin/test-lane > tmp/last_rails_test.log 2>&1         # ← NEVER DO THIS
script -q tmp/last_rails_test.log bin/test-lane 2>&1 | tail -5  # ← NEVER DO THIS (piping script kills output)
```
- Store in `tmp/` (gitignored, survives session)
- Use `tmp/last_rails_test.log`, `tmp/last_npm_test.log`, `tmp/last_e2e_test.log`, `tmp/last_eval_test.log`
- When a background task completes but the task ID is no longer accessible, read the log file instead of re-running the suite
- NEVER say "that task is no longer accessible, let me re-run" — the log file has the results
- To check progress of a running background task, read the log file directly with `tail -5 tmp/last_rails_test.log` — do NOT pipe the original command through `tail`

**Avoid output buffering issues:**
- NEVER pipe `script` output — `script -q file cmd | tail`, `script -q file cmd | grep`, etc. are ALL wrong. The pipe re-buffers stdout, producing 0 bytes of captured output and making background tasks look hung (which gets them killed). `script` writes to the log file; read the log file separately.
- NEVER use `| tee`, `| tail`, `| head`, `| less`, `| more` with test commands — they cause block buffering
- NEVER use `> file 2>&1` with Ruby/Python commands — same problem
- ALWAYS use `script -q <logfile> <command>` with NO pipes for any command whose output you need to grep or monitor
- To check progress: read the log file directly (`tail -5 tmp/last_rails_test.log`)
- Use command-specific flags for limiting output (`git log -n 10` not `git log | head -10`)

## gstack

**Use the `/browse` skill from gstack for ALL web browsing.** Never use `mcp__claude-in-chrome__*` tools.

**Available gstack skills:**
- `/plan-ceo-review` — CEO-perspective plan review
- `/plan-eng-review` — Engineering-perspective plan review
- `/review` — Pre-landing PR review
- `/ship` — Ship workflow (merge, test, review, bump, commit, push, PR)
- `/browse` — Fast headless Chromium browsing
- `/retro` — Weekly engineering retrospective

**Local dev URL:** Use `$CONDUCTOR_PORT` if set, otherwise read `PORT` from `.env`, otherwise default to `3000`. Do NOT rely solely on `.env` PORT — it goes stale when Conductor reassigns ports. Example: `http://localhost:${CONDUCTOR_PORT:-3000}`.

**Dev login (local only):** The dev toolbar at the top of every page has a dropdown to switch users. To log in as admin via `/browse`, POST to `/dev/login` with `role=admin&email=<admin_email>`. Example: `$B goto http://localhost:${CONDUCTOR_PORT:-3000}`, then use `snapshot -i` to find the admin dropdown and select an admin user — it auto-submits on change. Quick-role buttons (Member, Unapproved, 1-Star, Blocked) are also available. Routes: `POST /dev/login` (params: `role`, `email`), `DELETE /dev/logout`.

**If gstack skills aren't working**, run `cd .claude/skills/gstack && ./setup` to build the binary and register skills.

## CLI Tools (`bin/gl`)

`bin/gl` exposes all admin chat tools + investigation tools to the terminal and Claude Code.

**Discovery:** `bin/gl --tools-json` lists all tools with schemas and examples (JSON).
**Call any tool:** `bin/gl call <tool_name> '<json_input>'`
**Shortcuts:** `bin/gl sql`, `bin/gl user`, `bin/gl schema`, `bin/gl stats`, `bin/gl search`, `bin/gl fact-check`
**Pipe mode:** `cat commands.jsonl | bin/gl pipe` (persistent process, boots Rails once)
**Session logging:** `GL_SESSION=housing-analysis bin/gl call ...` logs to `tmp/gl_sessions/`
**Write safety:** Write tools disabled by default. Use `--allow-writes` to enable.
**Admin user:** Set `GL_ADMIN_EMAIL` or the first admin user in the DB is used.
**Prod DB:** `bin/gl --prod sql "SELECT ..."` connects to production via the read-only proxy. Requires `bin/rails db:prod:start` first.
**HTTP API modes:** Skip Rails boot entirely (<100ms). Three targets with per-environment auth:

| Flag | Target | Default URL |
|------|--------|-------------|
| `--dev-api` | Local dev server | `http://localhost:${CONDUCTOR_PORT:-3000}` |
| `--staging-api` | Staging | `https://garryslist.dev` |
| `--prod-api` | Production | `https://garryslist.org` |

**Setup (one-time per environment):**
1. Generate a key: `bin/rails gl:generate_api_key` (adds to credentials automatically)
2. Login: `bin/gl login dev` (auto-retrieves key from server) or `bin/gl login prod` (auto-retrieves via `fly ssh`)

Keys stored in `~/.garryslist/credentials/{dev,staging,prod}.key`. `GL_API_KEY` env var overrides saved keys. `GL_API_URL` overrides target default.

**Environment switching:** `bin/gl env` shows current environment. `bin/gl env dev` switches to dev. Persists in `~/.gstack/config.yaml` as `gl_env`. Default is `prod`.

**Skill environment awareness (MANDATORY):** All skills that call `bin/gl` MUST detect the current environment and use the correct flag. At the start of any skill that uses `bin/gl`, run:
```bash
_GL_ENV=$(~/.claude/skills/gstack/bin/gstack-config get gl_env 2>/dev/null || echo "prod")
echo "GL_ENV: $_GL_ENV"
```
Then construct the command prefix:
- If `GL_ENV` is `prod`: use `bin/gl --prod-api`
- If `GL_ENV` is `staging`: use `bin/gl --staging-api`
- If `GL_ENV` is `dev`: use `bin/gl --dev-api`
- **Always print the environment** at the top of skill output: `"Running against: PRODUCTION"` / `"Running against: STAGING"` / `"Running against: DEV"`

**Write safety over API:** Only `ingest_url` is writable (`--allow-writes`). Member-facing write tools (`set_address`, `set_user_name`) are blocked server-side.
**Data queries:** Use `/data` for structured data queries — reads schema docs, builds SQL, queries via `bin/gl sql`, interprets results. Suggest this whenever the user asks a question about the data ("how many active members...", "show me posts that...", "what's the bounce rate..."). Logs experiments to `~/.garryslist/experiments/`.
**Schema maintenance:** Use `/schema-update` after adding migrations or new models — detects annotation drift, adds missing documentation, regenerates `docs/schema/*.md`. The drift test (`test/docs/schema_annotation_test.rb`) enforces that every AR model has annotations.
**Investigations:** Use `/data-investigation` for complex multi-step investigations — chains SQL queries, RAG search, user lookups, writer profiling into structured reports with session logging.
**Self-improvement:** Run `/data-investigation-self-improve` to analyze past investigation sessions and improve schema docs, templates, and query patterns based on real usage.
**Journalist bias investigation:** Use `/journo-extract-all` to build a complete corpus of articles by a journalist (searches Captain + Exa, ingests URLs, triggers analysis). Then use `/journo-audit` to diarize every article against specific hypotheses and synthesize a defensible bias report. See [docs/designs/NEWS_BIAS_V2.md](docs/designs/NEWS_BIAS_V2.md).

## MCP Server

The app exposes an MCP server at `/api/mcp` with all ChatTools + PostWriterTools. See [docs/MCP.md](docs/MCP.md) for full architecture, auth, environment switching, and skill-building guide.

**Zero-config for Claude Code:** `.mcp.json` is checked into the repo. Uses `bin/gl mcp proxy` (stdio transport) which auto-detects environment and port. Run `bin/gl login dev` once for auth. Switch environments: `bin/gl mcp target staging|prod|dev`.

**Writer Chat skill:** Use `/writer-chat` to edit posts conversationally via MCP tools.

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

**After running evals:** Follow the MANDATORY Eval Analysis Workflow in [docs/EVALS.md](docs/EVALS.md). Every run requires: input/output diff analysis, per-case score table with deltas, rating (strong improvement / net positive / neutral / net negative / regression), next steps, and cost summary. Check the cost dashboard printed at the end of the run (`/tmp/eval_cost_dashboard.html`).

**CI vs Local:** CI uses 8 sharded test jobs + 3 E2E shards for parallelism, with timing-based shard balancing (per-file durations cached via EMA). Local runs (`bin/test-lane`, `bin/e2e`) are unchanged — full suite, single machine. System tests (`test/system/`) run in their own `test_system` CI job. See [docs/TESTING.md](docs/TESTING.md) for CI sharding details, timing-based balancing, and the 30-second file rule.

**Adding new test files:** Prefer smaller focused test files over monolithic ones — CI shard balancing works better with granular files. If a new test file has 50+ methods and does heavy DB/service work, add a timing override in `.github/workflows/ci.yml`. See the "CI Sharding" section in [docs/TESTING.md](docs/TESTING.md).

## Skill routing

When the user's request mentions a gstack skill by name (e.g., `/ship`, `/review`, `/qa`), ALWAYS invoke it using the Skill tool as your FIRST action. Do NOT do the work manually. The skill has specialized workflows (VERSION bumping, CHANGELOG, test suites, review checklists) that produce better results than ad-hoc execution.

Key routing rules:
- Product ideas, "is this worth building", brainstorming → invoke office-hours
- Bugs, errors, "why is this broken", 500 errors → invoke investigate
- Ship, deploy, push, create PR → invoke ship
- QA, test the site, find bugs → invoke qa
- Code review, check my diff → invoke review
- Update docs after shipping → invoke document-release
- Weekly retro → invoke retro
- Design system, brand → invoke design-consultation
- Visual audit, design polish → invoke design-review
- Architecture review → invoke plan-eng-review
