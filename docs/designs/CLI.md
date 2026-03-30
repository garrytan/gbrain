# CLI Investigation Platform: `bin/gl`

> "The best debugging tool is another engineer who already knows where everything is."

## What This Is

`bin/gl` turns every admin chat tool into a Unix command. Claude Code calls `bin/gl sql "SELECT ..."` the way a senior engineer would open a Rails console, except it has access to 37 tools — SQL queries, RAG search, fact-checking, article analysis, user lookup, job inspection, cron health, log reading, and deployment status — all with the same security layers (pg_query validation, column blocklists, row limits, statement timeouts) that protect the production chat.

The CLI exists because investigations are multi-step. "Why did this user's email bounce?" is never one query. It's lookup the user, check their email events, see if the digest cron ran, look for failed jobs, grep the logs. An engineer does this in 20 minutes with 6 terminal tabs. Claude Code does it in 30 seconds by chaining `bin/gl` calls.

```
Local mode (boots Rails):
  Claude Code ──bash──► bin/gl call <tool> '<json>'  ──► Rails boot ──► ChatTools::*
                    ►  bin/gl --tools-json            ──► Self-discovery (JSON schemas)
                    ►  bin/gl sql "SELECT ..."         ──► Convenience shortcuts
                    ►  stdin JSONL | bin/gl pipe       ──► Persistent process, boots once
                    ►  bin/gl --prod sql "..."         ──► Production read-only DB proxy

HTTP API mode (no Rails, <100ms):
  Claude Code ──bash──► bin/gl --dev-api call <tool> '<json>'      ──► localhost:3000 ──► Api::ToolsController
                    ►  bin/gl --staging-api call <tool> '<json>'   ──► garryslist-staging.fly.dev ──► Api::ToolsController
                    ►  bin/gl --prod-api call <tool> '<json>'      ──► garryslist.org ──► Api::ToolsController
```

## Why CLI, Not MCP

We considered MCP (Model Context Protocol) first. It maps perfectly to ChatTools — both use `name`, `description`, `input_schema`, `call(input)`. The adapter would be ~40 lines.

We chose CLI anyway:

**MCP costs:**
- Long-lived server process. If it crashes mid-conversation, Claude Code loses all tools.
- JSON-RPC over stdio. Any Rails initializer that writes to stdout (and several do) corrupts the protocol. You'd need `$stdout = $stderr` before Rails boots and carefully guard the original stdout reference.
- Debugging is painful. No REPL, no `binding.pry`, no simple `puts`. You're debugging a protocol inside a protocol.
- Server lifecycle management. MCP servers are subprocesses of Claude Code. Restart Claude Code, restart the server. Server hangs, you're stuck.

**CLI costs:**
- Rails boot time: ~2.3s warm, ~6.3s cold per invocation. Real, but not painful for investigation workflows where you're reading output between calls.
- No tool discovery at conversation start. Claude Code needs to run `bin/gl --tools-json` first, or rely on the CLAUDE.md docs.

**CLI wins:**
- Each invocation is stateless and self-contained. No server to crash.
- Works from the terminal. You can use it yourself, not just through Claude Code.
- Easy to test: `bin/gl stats members` just works.
- Easy to debug: add `--json`, read stderr, add a `puts` anywhere.
- Pipe mode (`bin/gl pipe`) solves the boot time problem for batch investigations — Rails boots once, processes JSONL from stdin.
- `--prod` flag is one line — sets `PROD_DB=1` before Rails boot. An MCP server would need an entirely different startup mode.

The one thing MCP does better is tool discovery at conversation start. We solved that with `bin/gl --tools-json` and a CLAUDE.md section that tells Claude Code to run it.

**Update (v1.28.0.0):** We now have an HTTP API layer (`Api::ToolsController`) that wraps ToolRunner with Bearer auth, rate limiting, and write gating. This is the natural bridge to MCP: `tools/list` → `GET /api/tools`, `tools/call` → `POST /api/tools/call`. The hard work (registry, auth, execution, logging) is done. MCP becomes a thin JSON-RPC 2.0 wrapper over the same endpoint. If Claude Desktop or Cursor integration becomes valuable, the adapter is ~40 lines.

## What You Can Do

### Database Investigation

The most powerful tool. Raw SQL with safety rails.

```bash
# How many members joined this month?
bin/gl sql "SELECT COUNT(*) FROM memberships WHERE status = 'active' AND created_at > '2026-03-01'"

# Who are the most recent applicants?
bin/gl sql "SELECT u.name, u.email_address, m.status, m.created_at
            FROM users u JOIN memberships m ON m.user_id = u.id
            ORDER BY m.created_at DESC LIMIT 10"

# What's the email delivery rate?
bin/gl sql "SELECT event_type, COUNT(*) FROM email_events
            WHERE created_at > NOW() - INTERVAL '7 days'
            GROUP BY event_type ORDER BY count DESC"

# Against production:
bin/gl --prod sql "SELECT COUNT(*) FROM users WHERE admin = true"
```

**Safety layers (all enforced inside QueryDatabaseTool):**
- pg_query AST parsing: only SELECT, WITH, EXPLAIN. INSERT/UPDATE/DELETE/ALTER/DROP rejected at parse time.
- Column blocklist: `password_digest`, `stripe_session_id` stripped from results.
- Row limit: MAX 100 rows per query (injected automatically).
- Statement timeout: `SET LOCAL statement_timeout = '10s'` per query.
- Audit log: every query logged with `[ADMIN_SQL] user=N status=OK rows=X ms=Y query=...`

### Model Introspection

Explore the schema without reading migration files.

```bash
# What columns does User have?
bin/gl schema User

# What associations does Post have?
bin/gl schema Post

# What enums exist on Membership?
bin/gl schema Membership
```

Returns columns with types, associations (has_many, belongs_to, has_one), enums with values, scopes, and validations. Useful for writing SQL queries — you see the exact column names and types.

### User Investigation

Full profile with screening, email stats, block list matches, social connections, device activity.

```bash
bin/gl user garry@garryslist.org
bin/gl user "Jane Smith"
bin/gl call lookup_user '{"query": "jane@example.com"}'
```

Returns: name, email, membership status, screening scores, affinity score, flags, block list matches, X/LinkedIn connections, email bounce status, application essays, recent chat history, device fingerprints.

### RAG Knowledge Search

Hybrid vector + keyword search across all ingested content — tweets, articles, blog posts, PDFs, videos.

```bash
bin/gl search "housing policy Bay Area"
bin/gl search "rent control arguments"
bin/gl call search_knowledge '{"query": "Prop 36 criminal justice", "source_types": ["article"]}'
```

Uses embedding similarity + keyword matching with RRF (Reciprocal Rank Fusion), optional reranking via `ChunkRerankingService`. Returns source citations with affinity scores.

### Article & Media Analysis

Search analyzed articles, profile writers, and profile outlets.

```bash
# Find SF Chronicle articles about housing from the last 90 days
bin/gl call search_articles '{"publication": "sf-chronicle", "topic": "housing", "days": 90}'

# Get a writer's full profile: bias/quality spider charts, hobby horses,
# violation fingerprint, core beliefs, go-to sources, missing perspectives
bin/gl call writer_profile '{"name": "Heather Knight"}'

# Get an outlet's full profile: stats, quality distribution, writer rankings,
# most egregious articles, violation fingerprint
bin/gl call outlet_profile '{"publication": "sf-chronicle"}'
```

WriterProfileTool delegates to `WriterProfileService.compute` — returns spider charts for bias and quality sub-scores, hobby horses (favorite topics by frequency), violation fingerprint (what kinds of journalistic violations this writer commits most), core beliefs (LLM-clustered from article analysis), go-to and missing sources.

OutletProfileTool delegates to `PublicationAnalyticsService.compute_all` — returns aggregate stats, quality tier distribution (excellent/good/fair/poor/very_poor), figure rankings (who the outlet covers positively vs negatively), writer rankings by bias and quality, and the most egregious articles with links.

### Fact-Checking

The full 3-call Opus pipeline with external search.

```bash
bin/gl fact-check https://sfchronicle.com/some-article
bin/gl call fact_check_article '{"url": "https://missionlocal.org/article/..."}'
```

Runs the article through `FactCheckService`: fetches the article, extracts claims, searches for counter-evidence via Exa/Perplexity/Captain/Grok, then scores each claim. Returns a structured report with claim-level verdicts.

### Election Data

Candidates, ballot measures, endorsements, historical results.

```bash
bin/gl call lookup_candidate '{"query": "London Breed"}'
bin/gl call lookup_election_results '{"race": "mayor", "year": 2024}'
bin/gl call get_endorsements '{}'
bin/gl call lookup_measure '{"measure": "Prop 36"}'
```

### Operations

Infrastructure health — jobs, crons, logs, deployments.

```bash
# Are any background jobs stuck?
bin/gl call inspect_jobs '{"action": "queue_depth"}'
bin/gl call inspect_jobs '{"action": "failed"}'
bin/gl call inspect_jobs '{"action": "workers"}'

# Are cron jobs running on schedule?
bin/gl call cron_status '{"action": "all"}'
bin/gl call cron_status '{"action": "overdue"}'

# Read application logs with filtering
bin/gl call read_logs '{"pattern": "DIGEST", "lines": 100}'
bin/gl call read_logs '{"log_file": "evals/20260327-test.txt"}'

# Check Fly.io deployment status
bin/gl call deployment_status '{"app": "both"}'
bin/gl call deployment_status '{"app": "production", "action": "releases"}'
```

### Platform Metrics

Pre-built admin dashboard stats.

```bash
bin/gl stats members
bin/gl stats content
bin/gl stats engagement
bin/gl stats applications
bin/gl stats emails
```

### News

Browse Bay Area news, fetch full articles, search the web.

```bash
bin/gl call browse_news '{"topic": "housing"}'
bin/gl call search_news_articles '{"query": "SF budget cuts"}'
bin/gl call search_web '{"query": "California housing bill 2026"}'
```

### Session Logging

Track multi-step investigations for review.

```bash
# Start a named session
GL_SESSION=housing-investigation bin/gl sql "SELECT ..."
GL_SESSION=housing-investigation bin/gl call writer_profile '{"name": "..."}'
GL_SESSION=housing-investigation bin/gl call search_articles '{"topic": "housing"}'

# Review what you investigated
GL_SESSION=housing-investigation bin/gl call session_log '{}'
```

Each tool call appends to `tmp/gl_sessions/<session_id>.jsonl` with timestamp, tool name, input, duration, and result length. The session_log tool reads this back as a formatted table.

## Investigation Workflows

The investigation templates in `lib/gl/investigations/` are guided workflows — they tell Claude Code (or a human) what sequence of tools to chain for common investigations.

### Outlet Analysis

The canonical use case: "Analyze SF Chronicle's housing coverage."

```
1. bin/gl call outlet_profile '{"publication": "sf-chronicle"}'
   → See aggregate stats, quality distribution, writer rankings

2. bin/gl call search_articles '{"publication": "sf-chronicle", "topic": "housing", "limit": 50}'
   → Get the articles, sorted by quality/bias

3. For each writer in the rankings:
   bin/gl call writer_profile '{"name": "<name>", "publication": "sf-chronicle"}'
   → Spider charts, hobby horses, violations, beliefs, sources

4. For flagged articles (high violations):
   bin/gl call fact_check_article '{"url": "<url>"}'
   → Claim-level fact checks

5. Cross-reference with RAG:
   bin/gl search "sf chronicle housing coverage patterns"
   → What does our knowledge base say?

6. Synthesize: roll up patterns across writers — shared violations,
   topic blind spots, sourcing gaps, figure treatment
```

This is the workflow that motivated the entire CLI. An outlet analysis is 20-50 tool calls. A human does it over a week. Claude Code does it in 5 minutes.

### User Debug

"Why can't this user log in?" / "Why didn't they get the digest?"

```
1. bin/gl user someone@example.com
   → Full profile, screening, email stats, block list, devices

2. bin/gl sql "SELECT status, created_at FROM memberships WHERE user_id = <id>"
   → Membership timeline

3. bin/gl sql "SELECT event_type, COUNT(*) FROM email_events WHERE email = '<email>' GROUP BY event_type"
   → Email delivery breakdown

4. bin/gl call inspect_jobs '{"action": "failed"}'
   → Any failed jobs for this user?

5. bin/gl call read_logs '{"pattern": "<email>", "lines": 100}'
   → What do the logs say?
```

### Delivery Investigation

"Digest emails didn't go out this morning."

```
1. bin/gl call cron_status '{"action": "all"}'
   → Did the digest cron fire?

2. bin/gl call cron_status '{"action": "overdue"}'
   → Is it overdue?

3. bin/gl call inspect_jobs '{"action": "failed"}'
   → DigestMailJob failures?

4. bin/gl call inspect_jobs '{"action": "queue_depth"}'
   → Is the mail queue backed up?

5. bin/gl sql "SELECT id, status, error_message, created_at FROM digest_runs ORDER BY created_at DESC LIMIT 5"
   → Recent digest run status

6. bin/gl call read_logs '{"pattern": "DIGEST", "lines": 100}'
   → Log errors
```

## Design Decisions

### Every tool is a ChatTool

New CLI tools (`SearchArticlesTool`, `JobInspectorTool`, etc.) inherit from `ChatTools::BaseTool` — the same interface as the 29 existing chat tools. Same `name`, `description`, `input_schema`, `call(input)` contract.

This means they're automatically available in Admin Chat too. If we later want "inspect jobs" as a chat tool, it's already there. The CLI doesn't create a parallel tool system — it exposes the one that exists.

### Thin adapters over reimplementation

`WriterProfileTool` is 92 lines. `WriterProfileService` is 360 lines. The tool calls `service.compute` and formats the hash as markdown. It doesn't replicate the spider chart math, belief clustering (which uses Haiku LLM calls internally), or multi-author splitting logic.

Same for `OutletProfileTool` → `PublicationAnalyticsService`, `CronStatusTool` → `CronScheduleHelper#load_task_statuses`. The tools are formatting layers, not logic layers.

### Read-only by default

Write tools (`set_address`, `set_user_name`, `update_user_profile`, `save_memory`, `set_user_district`) are blocked unless `--allow-writes` is passed. This makes Claude Code safe to use autonomously — it can investigate freely but can't mutate data without explicit opt-in.

Two tools are excluded entirely: `WriteReplyTool` and `ScoreApplicantTool`. These are workflow internals — terminal tools whose output is consumed by higher-level services via `tool_call_log`, not standalone results. They don't produce useful CLI output.

### Error-as-string detection

Most ChatTools signal errors by returning strings starting with `"Error:"` instead of raising exceptions. This is the right pattern for LLM tool calling (the LLM sees the error and adjusts), but wrong for CLI (exit 0 means success).

`ToolRunner#normalize_result` detects the `"Error:"` prefix and routes it to stderr + exit 1. In pipe mode, it logs to stderr and continues processing the next line.

### CitableResult normalization

`SearchKnowledgeTool`, `NewsArticleTool`, and `WebSearchTool` return arrays of Anthropic document blocks (via `CitableResult#build_document_block`) when citations are enabled. These are structured hashes like `{ type: "document", source: { type: "text", data: "content" } }`.

`normalize_result` extracts the text content from these blocks and joins them. The CLI doesn't need citation tracking — it needs readable text output.

### Prod access via flag, not env var

`PROD_DB=1` is the underlying mechanism (checked by `config/initializers/prod_db.rb` at Rails boot). But `--prod` is better UX:

1. It checks the proxy is actually running before Rails boots, failing fast with a clear error instead of a 3-second Rails boot followed by a connection refused.
2. It's self-documenting in command history: `bin/gl --prod sql "..."` is clearer than `PROD_DB=1 bin/gl sql "..."`.
3. It prevents the mistake of setting `PROD_DB=1` in your shell profile and accidentally running write operations against prod.

### HTTP API mode for production writes

`--prod` gives read-only DB access. For write operations (ingesting URLs, enqueueing jobs), use the HTTP API mode:

```bash
# One-time setup
bin/rails gl:generate_api_key                              # Generate key
bin/rails credentials:edit                                 # Add api.tools_key
bin/gl login prod                                          # Authenticate CLI (auto-retrieves key via fly ssh)

# Run tools against each environment
bin/gl --dev-api call admin_stats '{"category":"overview"}'          # Dev (localhost)
bin/gl --staging-api call admin_stats '{"category":"overview"}'      # Staging
bin/gl --prod-api call admin_stats '{"category":"overview"}'         # Production
bin/gl --prod-api --allow-writes call ingest_url '{"url":"..."}'    # Production write
```

Per-environment keys stored in `~/.garryslist/credentials/{dev,staging,prod}.key`. The HTTP client (`Gl::HttpClient`) uses stdlib `Net::HTTP`, skips Rails boot (<100ms). Write tools are restricted server-side: only `ingest_url` is allowed over the API.

## What We'd Build With 10 Years

The CLI as shipped is a direct tool wrapper. Here's what the investigation platform looks like if you keep pulling on this thread.

### Autonomous investigation agents

The current CLI requires Claude Code to decide what tool to call next. But the investigation templates are already structured workflows. The next step is an agent that runs the whole workflow autonomously:

```bash
bin/gl investigate outlet "sf-chronicle" --topic housing --output report.md
```

This would:
1. Load the outlet analysis template
2. Call outlet_profile, search_articles, writer_profile (for each writer), fact_check (for flagged articles)
3. Synthesize findings into a structured report
4. Save the report with all evidence

The agent would use the same ChatTools but with an LLM orchestration layer — essentially Admin Chat but headless, optimized for batch investigation rather than interactive conversation.

### Comparative analysis

Compare outlets against each other. "How does the Chronicle cover housing vs Mission Local?"

```bash
bin/gl compare outlets sf-chronicle mission-local --topic housing
```

Two outlet profiles, side-by-side writer rankings, shared vs unique violations, figure treatment comparison (who does each outlet treat positively vs negatively?), sourcing gap analysis.

### Temporal analysis

Track how coverage changes over time. "Has the Chronicle's housing coverage gotten more biased in 2026?"

```bash
bin/gl trend writer "Heather Knight" --months 12
bin/gl trend outlet sf-chronicle --topic housing --months 6
```

Monthly bias/quality scores, violation trends, topic shifts, source diversity changes. Requires storing historical snapshots of writer/outlet profiles — currently the services compute on-the-fly from article analysis records, which already have timestamps.

### Cross-outlet story tracking

"How did different outlets cover the housing bond measure?"

```bash
bin/gl story "housing bond Prop A" --outlets sf-chronicle,mission-local,sfstandard
```

Find all articles about a topic across outlets, compare framing, identify which facts each outlet included/excluded, score coverage completeness.

### Writer influence mapping

"Which writers are cited by other writers? Who sets the narrative?"

```bash
bin/gl influence "housing" --publication sf-chronicle
```

Analyze go-to sources across writers. If Writer A is frequently cited by Writers B, C, D, A is an influence node. Map the citation network. This is already partially computed — `WriterProfileService` tracks go-to sources per writer. The influence map would aggregate across writers.

### Automated beat monitoring

Continuous background analysis, not just on-demand.

```bash
bin/gl monitor add sf-chronicle --topic housing --alert-on "quality_score < 40"
bin/gl monitor add all --alert-on "new_violation:fabrication"
```

A cron job that runs outlet analysis nightly, detects quality drops, new violation patterns, or unusual coverage shifts, and alerts via email/Slack. The infrastructure exists (CronLog, SolidQueue, email system) — it's a new scheduled job that chains the CLI tools.

### Source verification network

"Is this source reliable? Who else uses them?"

```bash
bin/gl source "SF Planning Department spokesperson" --verify
```

Cross-reference sources across all analyzed articles. How often is this source cited? By which writers? In what context? Are their claims ever contradicted by other sources in our corpus?

### Full publication audit reports

Quarterly or annual audit of an outlet's coverage quality.

```bash
bin/gl audit sf-chronicle --period 2026-Q1 --format pdf
```

Generates a comprehensive report: executive summary, quality trends, writer scorecards, violation analysis, topic coverage map, comparison to peer outlets, sourcing diversity metrics. PDF or HTML output with charts.

### LLM-as-judge for editorial standards

Beyond bias/quality scoring — assess whether an article meets specific editorial standards.

```bash
bin/gl judge https://sfchronicle.com/article/... --standards ap-stylebook
```

Check: Is the headline supported by the article? Are sources identified by name? Are opposing viewpoints included? Is the language precise (no weasel words)? Are statistics contextualized? Each standard gets a pass/fail with evidence.

### Training data extraction

Use the analysis corpus to train models.

```bash
bin/gl extract training-data --task "headline-accuracy" --format jsonl
```

Pull structured training pairs from analyzed articles: (headline, article_body, is_supported). (claim, evidence, verdict). (article, quality_score, violations). The analysis database is a goldmine for fine-tuning journalism quality models.

### Real-time dashboard

A web dashboard powered by the same tools.

```bash
bin/gl dashboard --port 4000
```

Live updating charts: publication quality trends, writer scorecards, topic coverage heatmaps, violation frequency by outlet, source diversity indices. Backed by the same services (`PublicationAnalyticsService`, `WriterProfileService`) that the CLI wraps.

### Cross-platform analysis

Extend beyond articles to social media, podcasts, and video.

```bash
bin/gl analyze twitter-thread https://x.com/user/status/123
bin/gl analyze podcast https://podcasts.apple.com/episode/...
bin/gl analyze youtube https://youtube.com/watch?v=...
```

The content pipeline already ingests tweets, YouTube videos (transcription via Whisper), and TikTok/Instagram. The analysis layer currently focuses on articles. Extending bias/quality/violation analysis to other media types is the same pattern with different extraction.

### Community intelligence

Connect member expertise to coverage gaps.

```bash
bin/gl match-experts --topic "housing bond measure" --min-expertise 7
```

Use `UserMemory` (political operator scores, saved insights, chat history) to identify which members have deep expertise on a topic. When an outlet publishes a weak article on that topic, connect the member to the coverage gap — they could write a letter to the editor, contribute a correction, or provide context the reporter missed.

This is the ultimate vision: a civic intelligence platform where journalism quality analysis meets community expertise. The CLI is the foundation — it makes the data accessible. Everything else is orchestration.

### The self-improving investigation loop

This is the piece that makes everything above actually work. Without it, the CLI is a bag of tools. With it, the system gets smarter every time someone runs an investigation.

```
┌──────────────────────────────────────────────────────────────┐
│                                                              │
│  User: "analyze SF Chronicle housing coverage"               │
│                          │                                   │
│                          ▼                                   │
│  /data-investigation skill activates                         │
│    ├── reads docs/schema/content_and_publishing.md           │
│    ├── reads lib/gl/investigations/outlet_analysis.md        │
│    ├── chains: outlet_profile → search_articles →            │
│    │           writer_profile → fact_check_article            │
│    ├── produces structured report                            │
│    └── saves session transcript + metadata                   │
│                          │                                   │
│                          ▼                                   │
│  ~/.garryslist/data-investigation-sessions/                   │
│    ├── outlet-20260328-sfchron.jsonl    (tool call log)       │
│    └── outlet-20260328-sfchron.meta.json                     │
│        {                                                     │
│          "question": "analyze SF Chronicle housing coverage", │
│          "tools_used": ["outlet_profile", "search_articles"], │
│          "query_failures": ["ERROR: column 'author_name'     │
│            does not exist — did you mean 'author'?"],         │
│          "schemas_read": ["content_and_publishing.md"]        │
│        }                                                     │
│                          │                                   │
│               (after N sessions)                             │
│                          │                                   │
│                          ▼                                   │
│  /data-investigation-self-improve                             │
│    ├── reads all session metadata                            │
│    ├── finds: "author_name" used 3x, always fails           │
│    │          → correct column is "author"                   │
│    ├── finds: users always add a manual step for             │
│    │          block_list_matches after lookup_user            │
│    │          → missing from user_debug.md template          │
│    ├── updates docs/schema/content_and_publishing.md:        │
│    │   adds Query Recipe: "Articles by author"               │
│    │   adds Quirk: "Column is 'author', not 'author_name'"  │
│    ├── updates lib/gl/investigations/user_debug.md:          │
│    │   adds step 5: check block_list_matches                 │
│    └── regenerates schema docs from annotations              │
│                          │                                   │
│                          ▼                                   │
│  Next investigation reads improved docs                      │
│  → correct column name on first try                          │
│  → user_debug template includes block list step              │
│                                                              │
└──────────────────────────────────────────────────────────────┘
```

The key insight: every query failure and every manual workaround is signal. The `query_failures` field in session metadata captures every time Claude used the wrong table name, missed a join, or hit a JSONB quirk. The `tools_used` vs what the user actually typed reveals when a tool exists but wasn't discovered. The investigation templates that users manually augment reveal missing steps.

This isn't AI "learning" in the ML sense. It's structured documentation improvement driven by real usage data. The schema docs get more Query Recipes. The investigation templates get more steps. The CLAUDE.md gets more tool hints. Each improvement is a concrete edit to a markdown file, committed to git, reviewable in a PR.

The self-improvement skill (`/data-investigation-self-improve`) is designed to run periodically — after every 5-10 investigations, or weekly. It reads all session metadata, identifies patterns, and proposes edits. A human reviews the commit before it ships.

Over time, the system converges: the schema docs cover every real query pattern, the investigation templates cover every real workflow, and the CLAUDE.md hints cover every tool. New investigations succeed on the first try because the docs already answer every question Claude would ask.

That's the cathedral. Not the CLI tools. Not the schema docs. The feedback loop.

### Schema documentation as living infrastructure

The `docs/schema/*.md` files generated by `SchemaScaffoldGenerator` are not static documentation. They're the knowledge layer that makes investigations work.

Each schema domain file contains:
- **Model descriptions** from `== Data Documentation ==` annotations in model files
- **Column types and descriptions** from `== Key Columns ==` annotations
- **Status lifecycles** from `== Status Lifecycle ==` annotations (ASCII state machines)
- **JSONB schemas** from `== JSONB Schemas ==` annotations (what's inside each JSONB column)
- **Quirks** from `== Quirks ==` annotations (gotchas like "tweets is an array, not an object")
- **Non-standard FKs** from `== Non-Standard FKs ==` annotations
- **Rails introspection** — columns, associations, enums, scopes, validations (auto-generated)

The self-improvement loop adds:
- **Query Recipes** — working SQL examples for common queries, learned from real investigations
- **Index hints** — which columns are indexed and which queries will be slow
- **Join patterns** — how to correctly join tables (learned from failed queries)

The annotation format is designed to be both human-readable (in the model file) and machine-parseable (by `ModelAnnotationParser`). When a model annotation is updated, `bin/rails schema:scaffold` regenerates the docs. The annotations live in the source code, close to the columns they describe, so they stay current as the schema evolves.

Currently only `XThread` is fully annotated. The self-improvement loop will identify which models need annotations based on which tables appear in failed queries. Over time, every model that's ever been queried in an investigation gets annotated.

## File Map

```
# CLI layer
bin/gl                                    # Entry point, --prod/--{dev,staging,prod}-api flags, conditional Rails boot
lib/gl/cli.rb                             # Command dispatch, shortcuts, pipe mode, login, target resolution
lib/gl/tool_runner.rb                     # Tool registry, execution, normalization, session logging
lib/gl/http_client.rb                     # HTTP client for API mode (Net::HTTP, no Rails dependency)
lib/gl/investigations/*.md                # Guided investigation workflows
lib/tasks/gl.rake                         # gl:generate_api_key rake task

# API layer
app/controllers/api/base_controller.rb    # Bearer auth, rate limiting (overridable methods)
app/controllers/api/tools_controller.rb   # GET /api/tools, POST /api/tools/call (write-gated)

# Tools
app/services/chat_tools/base_tool.rb      # Interface: name, description, input_schema, call
app/services/chat_tools/*_tool.rb         # 29 existing + 9 new tools

# Upstream services (tools delegate to these)
app/services/writer_profile_service.rb    # Spider charts, beliefs, violations
app/services/publication_analytics_service.rb  # Outlet stats, rankings
app/services/concerns/cron_schedule_helper.rb  # Cron task statuses
app/controllers/health_controller.rb      # SolidQueue health patterns

# Schema documentation (self-improving)
app/services/schema_scaffold_generator.rb # Generates docs/schema/ from annotations
app/services/concerns/model_annotation_parser.rb  # Parses == Data Documentation == blocks
config/schema_domains.yml                 # Maps models to documentation domains
docs/schema/index.md                      # Domain index (8 domains)
docs/schema/*.md                          # Per-domain schema docs (auto-generated)
lib/tasks/schema.rake                     # bin/rails schema:scaffold

# Claude Code skills (the orchestration layer)
.claude/skills/data-investigation/SKILL.md           # Investigation orchestration
.claude/skills/data-investigation-self-improve/SKILL.md  # Self-improvement loop
.claude/skills/journo-extract-all/SKILL.md           # Journalist corpus builder
.claude/skills/journo-audit/SKILL.md                 # Journalist bias audit (diarization + synthesis)

# Session storage (self-improvement input)
~/.garryslist/data-investigation-sessions/*.jsonl     # Tool call logs
~/.garryslist/data-investigation-sessions/*.meta.json # Investigation metadata + query failures

# Investigation pipeline (NEWS_BIAS_V2)
app/models/investigation.rb              # Investigation record (JSONB diary)
app/services/source_network_service.rb   # Quoted source aggregation
app/services/writer_fingerprint_service.rb  # Ideological fingerprint
app/services/chat_tools/corpus_search_tool.rb  # Captain + Exa corpus search
app/services/chat_tools/ingest_url_tool.rb     # URL ingestion (write tool)
app/services/chat_tools/read_article_tool.rb   # Article + analysis reader

# Infrastructure
config/initializers/prod_db.rb            # PROD_DB=1 connection swap
test/lib/gl/*_test.rb                     # CLI + runner tests
test/services/chat_tools/*_test.rb        # Tool tests
```

## Investigation Pipeline (NEWS_BIAS_V2)

The CLI now supports a journalist bias investigation workflow via three new tools and two skills. See [docs/designs/NEWS_BIAS_V2.md](NEWS_BIAS_V2.md) for full design.

### New Tools

```bash
# Search external sources for a writer's articles (works locally or via API)
bin/gl call corpus_search '{"writer_name": "Jill Tucker", "datasets": "bay_area"}'

# Against production (uses production Captain API keys + datasets):
bin/gl --prod-api call corpus_search '{"writer_name": "Jill Tucker", "datasets": "bay_area"}'

# Ingest a URL into production (creates ContentSource, triggers analysis)
bin/gl --prod-api --allow-writes call ingest_url '{"url": "https://sfchronicle.com/education/article.html"}'

# Read article text + full analysis data
bin/gl --prod-api call read_article '{"url": "https://sfchronicle.com/education/article.html"}'
bin/gl --prod-api call read_article '{"content_source_id": 123}'
```

### Write Tools

`ingest_url` is a write tool — it creates ContentSource records and triggers ArticleBiasAnalysisJob. Protected by `--allow-writes` flag in CLI, admin gate in chat.

### Skill Composition

Skills compose with CLI tools:
1. `/journo-extract-all` chains `corpus_search` → `ingest_url` (per URL) → `writer_profile` to build a corpus
2. `/journo-audit` chains `read_article` (per article) → LLM diarization → SQL updates to Investigation record

### Session-Based Investigation

Investigation records persist in prod DB (`investigations` table). Long investigations are resumable — the diary JSONB stores per-article entries. On resume, already-diarized articles are skipped.

```bash
# Check investigation status
bin/gl sql "SELECT id, title, status, jsonb_array_length(diary) as entries FROM investigations WHERE status != 'complete'"

# Read a specific investigation's diary
bin/gl sql "SELECT diary->0 FROM investigations WHERE id = 123"
```
