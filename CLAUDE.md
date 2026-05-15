# Claude Context for Garry's List

Garry's List is a 501(c)(4) civic engagement platform for the Bay Area and California. Users sign up, apply for membership (multi-step application), get approved by admins, pay via Stripe, and access members-only content.

**Session mode:** At session start, check if `.context/LONG_MODE` exists. If so, read it and operate in Long Mode for this session (see [### Long Mode](#long-mode) below).

## Critical Safety Rails

**Fly.io:** `fly.toml` points to **PRODUCTION**. EVERY staging command MUST use `--app garryslist-staging`. Verify `--app` before ANY destructive `fly` command. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). **To deploy to staging, use `bin/deploy-staging`** (uses `fly.staging.toml` which sets `RAILS_ENV=staging`). NEVER use bare `fly deploy --app garryslist-staging` — it uses `fly.toml` which has `RAILS_ENV=production` and will break staging.

**S3/CloudFront:** All media URLs MUST go through CloudFront — NEVER use `s3_url`, always `public_url` or `cdn_url`. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

**Rake tasks:** THIN ORCHESTRATION ONLY — all business logic MUST live in services with test coverage. See [docs/BATCH_PROCESSING.md](docs/BATCH_PROCESSING.md).

**Job Backend:** SolidQueue (NOT Sidekiq). See [MAINTENANCE.md](MAINTENANCE.md#queue-monitoring) for queue commands.

**HTTP client timeouts — socket-level, at client construction.** Every external HTTP client (Anthropic, OpenAI, Firecrawl, Faraday, raw `Net::HTTP`) MUST set `timeout:` / `read_timeout:` / `write_timeout:` on the **client constructor**, not via `Timeout.timeout { ... }` or per-request Ruby timeouts. Ruby-level timeouts cannot interrupt threads blocked in `ppoll`/`epoll_wait` — the 2026-04-15 staging incident wedged the queue for 45+ min because of this. See [docs/JOBS.md#timeouts](docs/JOBS.md#timeouts) for the rule and PR #896 for the canonical fix.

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

**Prompts are newsroom-aware (2026-04-27).** `PostPromptBuilder` and `PostWorthinessEvaluator` interpolate per-newsroom voice (via `newsroom.default_author` → `WritingVoice`) and editorial focus (`newsroom.editorial_focus` JSONB: audience description, include/exclude topics, tone notes, worthiness threshold). When making prompt changes, check both newsrooms — running evals only against GL won't catch RA regressions. See [docs/CONTENT_PIPELINE.md](docs/CONTENT_PIPELINE.md#per-newsroom-independence-2026-04-27) and [docs/OUTLETS.md](docs/OUTLETS.md#per-newsroom-voice--editorial-focus-schema-e-2026-04-27).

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
| [docs/ANALYTICS.md](docs/ANALYTICS.md) | ANY work on Ahoy, visit/event tracking, `Ahoy::Store`, token URL scrubbing, `FunnelSnapshot`, `PostMetricsSyncJob`, `AhoyPruneJob`, or analytics queries. Operational + architectural guide. PostHog was removed in PR #907 — do NOT reintroduce it. Schema details in [docs/schema/analytics.md](docs/schema/analytics.md). |
| [docs/JOBS.md](docs/JOBS.md) | Writing or modifying ANY `app/jobs/*` class, OR wiring up any new external HTTP client (Anthropic, OpenAI, Faraday, `Net::HTTP`, etc). Covers base classes (`ApplicationJob`, `HighMemoryJob`), queue topology, exception handling (don't swallow — let SolidQueue retry), idempotency, pitfalls, and the **socket-level HTTP timeout rule** (never `Timeout.timeout`; set `read_timeout`/`write_timeout` at client construction). |
| [docs/TESTING.md](docs/TESTING.md) | ANY test writing, failure investigation, stubbing, or rake task logic extraction. **Contains critical stubbing rules that prevent production bugs.** |
| [docs/EVALS.md](docs/EVALS.md) | ANY change to prompts, prompt builders, tools, tool definitions, eval fixtures, or eval judges. **Evals are mandatory before PR — contains run commands, caching rules, baseline comparison workflow, AND the mandatory post-run analysis workflow (input/output diff, score comparison, rating, next steps).** |
| [docs/OUTLETS.md](docs/OUTLETS.md) | ANY work on outlets, multi-site views, outlet-specific features, or outlet testing. **Contains outlet module interface, view resolution, dev switching, and test patterns.** |
| [docs/AGENTS.md](docs/AGENTS.md) | ANY work on `/agents/login`, `Agents::Token`, `Agents::Session`, `agent_pass` cookie, `bin/gl staging-url`, or QA flows that need to bypass an outlet gate. **Gate-bypass only — does NOT log anyone in. Don't fold admin auth into this primitive.** |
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
- **Split screens, don't cram.** Index = list + single "New X" CTA top-right (mirror the newsroom posts pattern). `/new` = standalone form with consequences/caveats. `/show` or `/edit` = detail view with destructive actions (Remove, Stop tracking, Unpublish) behind `data-turbo-confirm`. Never put inline add forms or destructive buttons on the index — hard to make work on mobile and overwhelms users.
- **Quiet index rows.** Each row gets at most one primary action — usually a quiet `View` link (or the title as the link). Publish/Unpublish/Pin/Archive/Reject/Delete all live on the show/edit page, not in every row. Bright destructive button toolbars in every row drown out the actual data. Reserve color in tables for *signal* (a red status badge), not affordance. Exceptions: lightweight non-destructive toggles (bookmark, star, batch-select checkboxes with a real bulk-action bar).

**UI Architecture (HTTP and UI are intertwined):**

HTTP and UI are not stacked layers — they're one thing. The URL *is* the screen the user is on. The HTTP verb *is* the user's intent. The resource hierarchy *is* the information architecture. Every UI decision is also a routing decision.

- **Resource-oriented routes (nouns, not verbs).** `resource :approval` (GET to view, POST to create, DELETE to revoke), not `post :approve`. The newsroom posts routes are the canonical model — `approvals`, `rejections`, `archives`, `visibilities`, `classifications`, `bookmarks`, `pins` are all resources, not actions on Post.
- **Sub-resources over custom member actions.** Before adding `member do; post :foo; end`, ask: *what noun is `foo`?* If `foo` has a lifecycle, promote it to its own `resource :foo`. Custom actions are a smell that the underlying noun hasn't been named yet.
- **Honor HTTP verbs.** GET reads (idempotent, cacheable, safe to bookmark). POST creates. PATCH/PUT updates. DELETE destroys. Never mutate state on GET.
- **Each resource has CRUD shape.** index / new / create / show / edit / update / destroy. If a screen doesn't fit the shape, you're missing a sub-resource.
- **Cache aggressively because REST makes it cheap.** Stable resource URLs unlock browser cache, Turbo Drive page cache, CDN, and Russian-doll fragment cache. Action-style URLs (`/posts/:id/approve`) defeat all of this.
- **Server-rendered HTML + Hotwire is the default.** Turbo Drive + Turbo Streams cover ~all CRUD UX with full back/forward, deep links, and free a11y. Reach for React only for genuinely interactive widgets (chat, editors).
- **Responsive + accessible aren't bolt-ons.** Mobile-first (sm/md/lg). Real semantic HTML — `<table>` for tabular data, `<button>` for actions, `<a>` for navigation, labels on form inputs, keyboard navigable. These come from splitting screens by resource (each does one thing).

**Reuse & Extraction (default to inline):**

Don't extract for visual similarity, line count, or hypothetical reuse. Premature partials and helpers cost more than they save: they add a name to remember, hide markup behind indirection, and require the right `locals:` shape every time.

- **Default: write the markup inline.** Two similar ERB blocks is fine. Three is fine.
- **Extract on the third real repetition with the same meaning** — same resource, same intent. Not the third lookalike.
- **Name partials after resources.** `_post_row.html.erb`, `_x_account_row.html.erb` (good). `_card.html.erb`, `_section.html.erb`, `_table_row.html.erb` (bad — markup-shape names rot across resources).
- **Helpers encode domain decisions, not markup.** `post_status_badge(post)` (knows the lifecycle) is good; `def cta_button(text, url)` (just styling) is noise — put the Tailwind classes in the view.
- **Free reuse is free.** `<%= render @posts %>` (collection rendering with `_post.html.erb`) costs nothing. Use it.
- **Smells:** wrapper partials that just pass props through, partials with 6+ locals (you're hiding a function call behind a render), generic "BaseCard" / "Section" / "Container" components (always grow into a worse Tailwind), one-liner helpers.
- **The test:** if the partial's name describes a domain concept (`_post_row`), extract. If it describes markup shape (`_form_section`), don't.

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

**structure.sql — MANDATORY read before ANY `git checkout` of this file.** Full decision tree, classification rules (functional vs cosmetic), rebase rule, and incident history in [docs/STRUCTURE_SQL.md](docs/STRUCTURE_SQL.md). ⚠️ Has broken production three times (PRs #404, #472, #558).

**Legacy `jurisdictions` table (write-compat only):** The Jurisdiction model and table are retired for all READS — display names, dedup keys, and Office lookups all derive from `ocd_id` via `OcdIdBuilder`. However, `offices.jurisdiction_id` is still NOT NULL in the schema, so `ElectionImportService#find_or_create_office!` calls `find_or_create_jurisdiction_for_compat!` to satisfy the constraint when creating new offices. Nothing reads the jurisdiction rows. A follow-up migration will drop the FK and table. Do NOT add new reads from `Jurisdiction` — use `OcdIdBuilder.code_from_ocd_base(office.ocd_id)` or `OcdIdBuilder.jurisdiction_name_from_ocd_id(ocd_id)` instead.

### Workspaces & Database
> **Full setup docs:** See [MAINTENANCE.md](MAINTENANCE.md#workspace-management)

Quick ref: `bin/setup-workspace`, `CONFIRM_RESTORE=1 bin/rails "db:backup:restore_lite[latest,dev]" 2>&1` (preferred — ~15× faster, excludes data from heavy tables like `user_emails`/`posts`/`user_memories` but keeps schema + all event/invitation/webhook data), `CONFIRM_RESTORE=1 bin/rails "db:backup:restore[latest,prod]" 2>&1` (full), `bin/rails db:prod:start`

**For Claude (prod DB):** Track proxy state across session. Check `~/.garryslist/prod_db/proxy.pid` for state. If proxy not running, ask user to run `bin/rails db:prod:start`. Once confirmed running, use `PROD_DB=1 bin/rails runner "..."` freely without re-checking. Safety: read-only queries only.

### Planning
- At END of plan, ask "Is this over-engineered?" - give chance to simplify
- **Plan mode = investigation mode** - Plan mode only prevents writing code to the workspace. Prod DB queries (read-only via tunnel), browser checks, and deep exploration are all fair game — do the investigation IN plan mode, then use the plan file to capture findings and any code changes needed.

### Long Mode

Autonomous work mode for bigger features. **Activation:** "GO LONG MODE" (creates `.context/LONG_MODE`). **Deactivation:** "SHORT MODE" / "STOP" / PR merge.

At session start, if `.context/LONG_MODE` exists, read [docs/LONG_MODE.md](docs/LONG_MODE.md) and operate per that spec: safety rails (never relaxed), approval gates (autonomous), decision log at `.context/long_mode_decisions.md`, hard blockers, scope expansion rules, autonomous workflow, and session history upload.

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

**See [docs/BASH.md](docs/BASH.md) for the full rules on background tasks and output buffering.** TL;DR: For any long-running test/eval/build command whose output you need to grep or monitor, ALWAYS use `script -q tmp/<log> <cmd>` with NO pipes — NEVER `| tee`, `> file`, or pipe `script` output. Read the log file directly (`tail -5 tmp/last_rails_test.log`) to check progress. Logs live at `tmp/last_{rails,npm,e2e,eval}_test.log`.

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

**gstack is installed globally at `~/.claude/skills/gstack` — never vendored in this repo.** `bin/setup-workspace` clones and runs `./setup --team` automatically. `.claude/hooks/check-gstack.sh` blocks Skill tool calls if it's missing. To install manually:
```bash
git clone --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack
cd ~/.claude/skills/gstack && ./setup --team
```
To upgrade: `/gstack-upgrade`. If skills aren't loading, restart your AI tool after install.

## CLI Tools (`bin/gl`)

`bin/gl` exposes all admin chat tools + investigation tools to the terminal and Claude Code. **Full architecture, HTTP API, auth, and investigation patterns: [docs/designs/CLI.md](docs/designs/CLI.md).**

**Common usage:**
- Discovery: `bin/gl --tools-json` — all tools with schemas (JSON)
- Call any tool: `bin/gl call <tool_name> '<json_input>'`
- Shortcuts: `bin/gl sql|user|schema|stats|search|fact-check`
- Prod DB: `bin/gl --prod sql "..."` (read-only; needs `bin/rails db:prod:start`)
- HTTP API (skip Rails boot): `--dev-api` / `--staging-api` / `--prod-api`. One-time: `bin/gl login {dev,prod}`.
- Environment: `bin/gl env [dev|staging|prod]` (persists in `~/.gstack/config.yaml` as `gl_env`; default `prod`)
- Write safety: disabled by default; `--allow-writes` to enable. Over API, only `ingest_url` is writable.

**Skill environment awareness (MANDATORY):** All skills that call `bin/gl` MUST detect the current environment and use the correct flag. Run at skill start:
```bash
_GL_ENV=$(~/.claude/skills/gstack/bin/gstack-config get gl_env 2>/dev/null || echo "prod")
echo "GL_ENV: $_GL_ENV"
```
Use `bin/gl --{prod,staging,dev}-api` accordingly and print `"Running against: PRODUCTION|STAGING|DEV"` at the top of skill output.

**Related skills:**
- `/data` — structured data queries (suggest whenever user asks about data)
- `/schema-update` — run after migrations; maintains `docs/schema/*.md`
- `/data-investigation` — multi-step investigations with session logging
- `/data-investigation-self-improve` — analyzes past sessions to improve docs/templates
- `/journo-extract-all` + `/journo-audit` — journalist bias pipeline (see [docs/designs/NEWS_BIAS_V2.md](docs/designs/NEWS_BIAS_V2.md))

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
