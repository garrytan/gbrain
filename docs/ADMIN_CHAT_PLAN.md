# Admin Chat: Command Module for Garry's List

> **Status:** Phases 1-3 shipped. Phase 4 partially shipped via Writer Chat (Post Gen 2.0).
> **Last updated:** 2026-03-29

## Vision

A super-powered chat interface for admins that acts as a command center for the entire platform. Think of it as the difference between a user-facing app and a terminal, same underlying system, but with full access and control.

## Current State

Admin Chat is live at `/admin/chats`. 43 tools available including SQL queries, RAG search, user lookup, job inspection, cron health, log reading, deployment status, election discovery, fact-checking, article analysis, writer profiling, and corpus search. The CLI (`bin/gl`) exposes all the same tools to the terminal and Claude Code. Read-only by design (see CLAUDE.md: "admin chat is read-only forever").

## Original Motivation (shipped)

The original plan called for:

## Core Capabilities

### 1. Knowledge & Content
What you already have, but with full access:
- Search your entire tweet archive
- Find content by any criteria (affinity score, source type, date range)
- See bundle relationships, thread contexts, quote chains

### 2. Community Intelligence
Understand your users as a group:
- Aggregate profile/memory analysis ("What do my users care about?")
- User cohort queries ("Verified users who joined this month")
- Engagement patterns ("Which posts drive the most comments?")
- Onboarding funnel visibility

### 3. Content Operations
Manage the knowledge base:
- View ingestion status, missing embeddings, OCR failures
- Trigger crawls, re-indexing, bundle rebuilding
- Draft posts from existing content
- Review and reclassify affinity scores

### 4. System Operations
Run the platform:
- Execute rake tasks conversationally
- View job status and logs
- Health checks and diagnostics
- Graceful shutdown controls

### 5. Analytics
Numbers on demand:
- User growth, verification rates
- Content engagement metrics
- Chat usage patterns
- Custom queries without writing SQL

## Architecture

### Agent Structure

```
AdminChatAgent
├── Same Claude backbone as user chat
├── Elevated system prompt (you are Garry's command module)
├── Admin-only tool set
└── Full database read access, scoped write access
```

### Tool Categories

| Category | Tools | Risk Level |
|----------|-------|------------|
| Query | SearchContent, SearchUsers, QueryAnalytics | Low |
| Analyze | AggregateProfiles, EngagementReport, FunnelAnalysis | Low |
| Content | DraftPost, ReclassifyContent, TriggerCrawl | Medium |
| System | RunTask, ViewLogs, JobStatus | Medium |
| Dangerous | BulkUpdate, PurgeContent, ResetEmbeddings | High (confirm) |

### Access Control

```ruby
# Simple gate
before_action :require_admin!

def require_admin!
  redirect_to root_path unless current_user&.admin?
end
```

### UI Options

**Option A: Separate route**
- `/admin/chat` - dedicated admin chat page
- Different styling (dark mode? terminal aesthetic?)
- Clear visual distinction from user chat

**Option B: Mode toggle**
- Same `/chat` route, but admins see a toggle
- "Switch to Admin Mode" in the UI
- Swaps agent and tool set

**Option C: Slash commands**
- Single chat interface
- Admins can use `/admin` prefix to invoke admin tools
- `/admin users verified this week`
- Feels more like a terminal

Recommendation: Start with Option A for clear separation, consider Option C later for power users.

## Example Interactions

```
You: What are users asking about most this week?

Admin Chat: Based on 847 chat messages this week, top topics:
1. Housing policy (23%) - mostly about Prop 21
2. SF crime stats (18%) - comparing to your tweets
3. School board (12%) - upcoming election
4. YIMBY groups (9%) - looking for recommendations
```

```
You: Show me users who signed up but never verified

Admin Chat: 34 users signed up but haven't uploaded receipts:
- 12 created accounts in last 7 days (might still be deciding)
- 22 are 7+ days old (likely stuck or abandoned)

Want me to draft a re-engagement email for the 22?
```

```
You: Run the quote fetcher for tweets from yesterday

Admin Chat: Starting ArchiveQuoteFetcher for 12 tweets from yesterday...
[Progress updates via streaming]
Done. Fetched 8 quote tweets, 3 had no quotes, 1 failed (tweet deleted).
```

```
You: Draft a post about my housing takes

Admin Chat: Based on 47 tweets about housing policy, here's a draft:

**Title:** Why I'm YIMBY: A Collection of Thoughts

[Draft content synthesized from tweets...]

Want me to save this as a draft post, or refine it first?
```

## Implementation Phases

### Phase 1: Foundation — SHIPPED
- [x] AdminChatController with admin gate (`Admin::ChatsController`)
- [x] Admin system prompt with elevated access
- [x] 43 tools: SQL queries, RAG search, user lookup, admin stats, election tools
- [x] UI at `/admin/chats` (Option A chosen: separate route)

### Phase 2: Intelligence — SHIPPED
- [x] `AdminStatsTool` (members, content, engagement, applications, emails)
- [x] `LookupUserTool` (full profile with screening, email stats, block list, social connections)
- [x] `QueryDatabaseTool` (read-only SQL with pg_query AST validation)
- [x] `SearchKnowledgeTool` (hybrid vector + keyword search)

### Phase 3: Operations — SHIPPED
- [x] `JobInspectorTool` (queue depth, failed jobs, workers, job detail)
- [x] `CronStatusTool` (all crons, overdue detection)
- [x] `LogReaderTool` (tail logs with pattern filtering)
- [x] `DeploymentStatusTool` (Fly.io app status)
- [x] `IngestUrlTool` (URL ingestion, write-gated)

### Phase 4: Content Creation — PARTIALLY SHIPPED
- [x] Writer Chat (Post Gen 2.0, v1.26.0.0) — full agentic writer with 9 PostWriterTools
- [ ] BulkOperations — deferred (admin chat is read-only by design)

## Resolved Questions

1. **Write access:** Read-only forever. Admin UI handles all mutations. CLI `--allow-writes` only for `ingest_url`.
2. **Streaming:** Yes, SSE streaming for chat responses.
3. **Memory:** `SaveMemoryTool` and `RecallMemoriesTool` for per-user context.
4. **Multi-turn:** Full conversation history included in context.
5. **Audit log:** All tool calls logged via ToolRunner session logging. CLI sessions in `tmp/gl_sessions/`.

## CLI Extension (v1.28.0.0)

All admin chat tools are also available via `bin/gl` CLI and the HTTP API (`--dev-api`, `--staging-api`, `--prod-api`). See [CLI.md](designs/CLI.md) and CLAUDE.md CLI Tools section.
