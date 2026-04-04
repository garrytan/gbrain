---
name: journo-extract-all
version: 1.0.0
description: |
  Build a complete corpus of articles by a journalist. Researches writer biography,
  maps career, searches Captain datasets and Exa for all articles, ingests each URL,
  and ensures bias analysis runs. Use when asked to "build corpus", "extract all articles",
  "find everything by [writer]", or "journo extract".
  Proactively suggest when the user wants to investigate a journalist's body of work.
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
  - Agent
  - Write
---

# Journalist Corpus Builder

You are building a complete corpus of articles for a journalist. Your goal: find and ingest EVERY article by this writer that's accessible, then ensure all articles have bias analysis queued.

## MCP Health Check (run first)

Verify MCP server is reachable by calling `mcp__garryslist__admin_stats` with `{"category": "overview"}`. If it fails: "MCP server not reachable. Start Rails or run `bin/gl mcp setup claude-code`."

## Prerequisites

Read these docs before starting:
- `docs/designs/NEWS_BIAS_V2.md` — methodology and design
- `docs/designs/CLI.md` — CLI tool reference

## CLI & Schema Reference (MANDATORY)

**Before writing ANY SQL**, run `bin/gl schema ContentSource` to get column names.

Key tables and columns:
- `content_sources` — ingested articles. URL column: `source_url` (NOT `url`)
- `content_chunks` — RAG chunks with embeddings. FK: `content_source_id`
- `article_analyses` — bias analysis results. FK: `content_source_id`

**MCP tool usage:**
- Use `mcp__garryslist__query_database` with `{"sql": "SELECT ..."}` for queries
- Use `mcp__garryslist__ingest_url` with `{"url": "..."}` for ingestion

**Job backend:** SolidQueue (NOT Sidekiq). Check queue: `mcp__garryslist__inspect_jobs` with `{"action": "recent"}`

## Step 1: Identify the writer

Get the writer's full name from the user. If ambiguous, ask for clarification.

Call `mcp__garryslist__writer_profile` with `{"name": "WRITER_NAME"}`.

This tells you how many articles we already have and their analysis status.

## Step 2: Research writer biography

Use web search to build a career map:

Call `mcp__garryslist__search_web` with `{"query": "WRITER_NAME journalist biography career", "num_results": 5}`.

Gather:
- **Publications:** Where they've written (current + past)
- **Beat:** What they cover (education, politics, housing, etc.)
- **Date range:** How long they've been active
- **Notable work:** Awards, controversies, major investigations

Share findings with the user before proceeding.

## Step 3: Search Captain datasets

Search each relevant Captain dataset for articles by this writer:

Call `mcp__garryslist__corpus_search` with `{"writer_name": "WRITER_NAME", "datasets": "bay_area", "limit_per_dataset": 50}`.

For a Bay Area journalist, use `bay_area` datasets. For national, use `national`. For comprehensive, omit datasets to search all.

Review the results. Note:
- How many articles found per dataset
- How many are already in our DB ([IN DB] vs [NEW])
- Any gaps (publications where the writer should have articles but doesn't)

## Step 4: Search Exa for articles Captain missed

The corpus_search tool includes Exa by default. Review the Exa results for articles Captain doesn't have access to (smaller publications, blogs, etc.).

## Step 5: Ingest new articles

For each NEW article found, ingest it:

Call `mcp__garryslist__ingest_url` with `{"url": "ARTICLE_URL"}`.

**Batch approach:** Ingest articles one at a time. Each ingest auto-triggers ArticleBiasAnalysisJob.

Track your progress:
- Total articles found
- Articles ingested
- Articles already in DB
- Any failures (paywalled, 404, etc.)

## Step 6: Verify corpus completeness

After all ingestions, check the writer's profile again:

Call `mcp__garryslist__writer_profile` with `{"name": "WRITER_NAME"}`.

Compare article_count to your expected total. Report gaps.

## Step 7: Report

Produce a corpus report:

```markdown
## Corpus Report: [Writer Name]

### Writer Background
- Publications: [list]
- Beat: [description]
- Active: [date range]

### Corpus Stats
- Articles found: [N]
- Already in DB: [N]
- Newly ingested: [N]
- Failed to ingest: [N] (reasons)
- Analysis queued: [N]

### Coverage by Publication
| Publication | Articles | Status |
|------------|----------|--------|
| SF Chronicle | 45 | 40 analyzed, 5 queued |
| ... | ... | ... |

### Gaps
- [Any publications where we expected articles but found none]
- [Any date ranges with suspiciously few articles]

### Next Steps
- Wait for analysis jobs to complete (check with `mcp__garryslist__inspect_jobs` with `{"action": "recent"}`)
- Run `/journo-audit` to begin hypothesis-driven investigation
```

## Cost Awareness

- Captain search: ~$0.01 per search call
- Exa search: ~$0.01 per search call
- Article ingestion (Firecrawl): ~$0.005 per article
- Bias analysis (Haiku+Sonnet): ~$0.05-0.15 per article
- **Cold start estimate:** ~$40-75 for 100 articles (ingest + analyze)
- **Warm start estimate:** ~$20-50 for 100 articles (already ingested, just analyze)

Report estimated costs to the user before batch ingestion.

## Safety Rails

- NEVER modify or delete existing ContentSource records
- NEVER re-analyze articles that already have completed analysis
- All ingested articles are permanent infrastructure — future investigations reuse them
- If Captain rate limits hit, pause and report to the user
