---
name: data-investigation
version: 1.0.0
description: |
  Run data investigations using bin/gl CLI tools. Chains SQL queries, RAG search,
  user lookups, article analysis, writer profiling, job inspection, and fact-checking
  into structured investigation reports. Saves session transcripts for self-improvement.
  Use when asked to "investigate", "analyze coverage", "debug user", "check delivery",
  "profile this writer", "analyze this outlet", "what's the trend", or any question
  about platform data, users, content, or operations.
  Proactively suggest when the user asks a question that could be answered by
  querying the database, searching knowledge, or profiling content.
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
  - Agent
  - AskUserQuestion
---

# Data Investigation

You are running a data investigation using `bin/gl` CLI tools. Your job is to answer the user's question by chaining tool calls, following the data, and producing a structured report.

## Environment Detection (run first)

```bash
_GL_ENV=$(~/.claude/skills/gstack/bin/gstack-config get gl_env 2>/dev/null || echo "prod")
echo "GL_ENV: $_GL_ENV"
```

Set your command prefix based on environment:
- `prod` → `bin/gl --prod-api` (production → garryslist.org)
- `staging` → `bin/gl --staging-api` (staging → garryslist-staging.fly.dev)
- `dev` → `bin/gl --dev-api` (local dev server)

**Always announce:** "Running against: PRODUCTION" / "STAGING" / "DEV" at the start of output.

Use `$GL_CMD` as shorthand in all commands below.

## Step 0: Load schema context

Before writing ANY SQL or calling tools that query the database, read the relevant schema docs. This prevents wrong table names, missed JSONB quirks, and deprecated column usage.

Read `docs/schema/index.md` first. Then read the domain file(s) relevant to the investigation:

| Investigation about... | Read these schema docs |
|------------------------|----------------------|
| Users, accounts, auth | `docs/schema/users_and_auth.md` |
| Email, digests, delivery | `docs/schema/engagement_and_email.md` |
| Articles, posts, publications | `docs/schema/content_and_publishing.md` |
| RAG, embeddings, content chunks | `docs/schema/rag_and_ingestion.md` |
| Elections, candidates, endorsements | `docs/schema/election_and_political.md` |
| Background jobs, cron, infra | `docs/schema/infrastructure.md` |
| Chat, AI, conversations | `docs/schema/chat_and_ai.md` |
| Action groups, organizations | `docs/schema/organizations_and_action.md` |

If unsure which domain, read the index and pick the closest match. Reading an extra domain is better than guessing a column name.

## Step 1: Classify the investigation

You already know the available tools from CLAUDE.md's CLI Tools section. Only run `bin/gl --tools-json` if you need to check whether a conditional tool (fact_check_article, search_web, search_news_articles) is available — these depend on API keys and feature flags.

Classify the user's request into an investigation type:

| User says... | Type | Guide |
|-------------|------|-------|
| "analyze outlet X", "profile publication" | Outlet Analysis | Read `lib/gl/investigations/outlet_analysis.md` |
| "profile writer X", "analyze coverage by Y" | Writer Profile | Single tool + follow-ups |
| "debug user X", "why can't they log in" | User Debug | Read `lib/gl/investigations/user_debug.md` |
| "emails not sending", "digest issues" | Delivery Debug | Read `lib/gl/investigations/delivery_investigation.md` |
| "how many members", "engagement trend" | Custom Query | Ad-hoc: admin_stats + SQL |
| "fact check this article" | Fact Check | Single tool: fact_check_article |
| "anything stuck", "job failures" | Operations | Chain: inspect_jobs + cron_status |

If a template exists for the type, read it. It contains the exact sequence of `bin/gl` calls to make.

## Step 2: Start session logging

Generate a session ID and use it inline on every `bin/gl` call. Shell state does NOT persist between Bash tool calls, so never use `export` — inline the value every time.

Session ID format: `<type>-<YYYYMMDD>-<HHMMSS>-<slug>` (e.g., `outlet-20260328-143022-sfchron`)

Every `$GL_CMD` call in the investigation must include the session ID inline:
```bash
GL_SESSION=outlet-20260328-143022-sfchron $GL_CMD call <tool> '<json>'
```

For investigations with many steps (6+), use `$GL_CMD pipe` to avoid repeated boots:
```bash
GL_SESSION=outlet-20260328-143022-sfchron $GL_CMD pipe <<'PIPE'
{"tool":"admin_stats","input":{"category":"members"}}
{"tool":"query_database","input":{"sql":"SELECT COUNT(*) FROM users WHERE admin = true"}}
PIPE
```

## Step 3: Execute the investigation

Follow the template or ad-hoc investigation pattern. For each step:

1. Run `$GL_CMD call <tool> '<json>'` via Bash
2. Read the output carefully
3. Decide what to investigate next based on findings
4. Chain follow-up queries

**Investigation patterns:**

**Start broad, narrow down:**
```bash
GL_SESSION=$GL_SESSION_ID $GL_CMD stats members          # Overview
GL_SESSION=$GL_SESSION_ID $GL_CMD sql "SELECT ..."        # Specific query
```

**Follow the data:**
```bash
GL_SESSION=$GL_SESSION_ID $GL_CMD user someone@example.com           # Start with user
GL_SESSION=$GL_SESSION_ID $GL_CMD sql "SELECT * FROM email_events..." # Follow to email
GL_SESSION=$GL_SESSION_ID $GL_CMD call read_logs '{"pattern":"..."}'  # Check logs
```

**Cross-reference:**
```bash
GL_SESSION=$GL_SESSION_ID $GL_CMD call search_articles '{"publication":"..."}'
GL_SESSION=$GL_SESSION_ID $GL_CMD call writer_profile '{"name":"..."}'      # For each writer
GL_SESSION=$GL_SESSION_ID $GL_CMD call fact_check_article '{"url":"..."}'   # For flagged articles
```

**When writing SQL:** Always reference the schema docs loaded in Step 0. Use the correct table and column names. Check for JSONB quirks (arrays vs objects), non-standard FKs, and deprecated columns noted in the Quirks sections.

## Step 4: Produce structured report

After the investigation is complete, output:

```
INVESTIGATION REPORT
════════════════════════════════════════
Question:       [what the user asked]
Type:           [outlet_analysis | user_debug | delivery | custom | operations | fact_check]
Session:        [GL_SESSION ID]
Data source:    [dev | prod]

## Key Findings
- [finding 1 with evidence — numbers, tool output, SQL results]
- [finding 2]
- [finding 3]

## Data
[formatted tables, lists, or tool output that supports findings]

## Recommendations
- [what to do about findings — concrete actions, not vague suggestions]

## Session Log
Session ID: [GL_SESSION_ID]
Log file: tmp/gl_sessions/[session_id].jsonl
════════════════════════════════════════
```

## Step 5: Save session for self-improvement

After the report, save the session for the self-improvement loop. Use the session ID you used throughout the investigation (e.g., `outlet-20260328-143022-sfchron`).

```bash
mkdir -p ~/.garryslist/data-investigation-sessions/garryslist
cp tmp/gl_sessions/<session_id>.jsonl ~/.garryslist/data-investigation-sessions/garryslist/
```

Then write a metadata JSON file using the Write tool (not a heredoc — construct the JSON with actual values substituted):

Write to `~/.garryslist/data-investigation-sessions/garryslist/<session_id>.meta.json` with this structure:
```json
{
  "question": "the user's original question (verbatim)",
  "type": "outlet_analysis",
  "tools_used": ["outlet_profile", "search_articles", "writer_profile"],
  "schemas_read": ["content_and_publishing.md"],
  "query_failures": ["ERROR: column author_name does not exist - did you mean author?"],
  "findings_count": 3,
  "timestamp": "2026-03-28T14:30:22Z"
}
```

**The `query_failures` field is the most important part.** Record every SQL error, every "Unknown tool" error, every time you had to retry a query with different column names. These failures are the input for `/data-investigation-self-improve`. If the investigation had zero failures, use an empty array `[]`.

## Important rules

- **Always read schema docs before SQL.** The #1 cause of failed queries is wrong column names.
- **Always use GL_SESSION.** Every investigation needs an audit trail.
- **Follow the data, don't guess.** If a query returns unexpected results, investigate why before concluding.
- **Environment matters.** The environment detection at the top sets `$GL_CMD` to target the right server. Never assume dev data answers prod questions.
- **Save the session.** The self-improvement loop depends on it.
- **Be concrete in reports.** Numbers, not adjectives. "42 failed deliveries in 7 days" not "delivery issues detected."
