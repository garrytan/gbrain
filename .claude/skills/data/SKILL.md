# /data — Query the Garry's List data model

Answer data questions using schema docs, model annotations, and SQL queries.
Read-only. Safe to run anytime. High frequency.

## MCP Health Check (run first)

Verify MCP server is reachable by calling `mcp__garryslist__admin_stats` with `{"category": "overview"}`.
If it fails: "MCP server not reachable. Start Rails or run `bin/gl mcp setup claude-code`."

## Workflow

### 1. UNDERSTAND the question
- Read `docs/schema/index.md` to identify the relevant domain file(s)
- For conceptual questions, start with `docs/schema/HOW_DATA_WORKS.md`

### 2. EXPLORE the schema
- Read the relevant `docs/schema/{domain}.md` file(s)
- For deep single-model detail: `mcp__garryslist__read_model_schema` with `{"model": "ModelName"}`
- Check the Query Recipes section in domain docs for pre-built SQL

### 3. QUERY the database
- Build SQL using query recipes + join patterns from docs
- Execute via `mcp__garryslist__query_database` with `{"sql": "SELECT ..."}` (read-only, AST-validated, 100-row cap, 10s timeout)
- For large result export: `mcp__garryslist__export_csv` with `{"query": "SELECT ..."}`

### 4. INTERPRET results
- Present results with context (what the numbers mean, not just the numbers)
- Note any data quirks relevant to the result (three-state booleans, denormalized fields, etc.)
- Suggest follow-up queries if the question leads to deeper analysis

### 5. DB INSPECTION FALLBACK
When docs/schema are unclear or incomplete, query the database directly via
`mcp__garryslist__query_database`:
- `SELECT DISTINCT status FROM memberships` — discover actual enum values
- `SELECT DISTINCT jsonb_object_keys(metadata) FROM posts WHERE metadata IS NOT NULL LIMIT 100` — discover JSONB keys
- `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'users'` — full schema
- Always prefer docs first, DB inspection second

## Key Gotchas (memorize these)

1. **User.verified? is NOT a column.** Join memberships WHERE status = 'active'.
2. **Post body is ActionText.** JOIN action_text_rich_texts ON record_type = 'Post'.
3. **Three-state booleans:** garrylist_worthy, post_worthy — nil = unevaluated, not false.
4. **Non-standard FKs:** author_id, writer_id, approved_by_id, blocked_by_id, created_by_id, posted_by_id all → users.
5. **Denormalized:** view_count, view_count_7d, median_time_on_page on posts — may be stale.
6. **Merge chains:** content_bundles.merged_into_id forms chains. Follow to canonical.
7. **Email type determines associations:** digest → digest_run_id, event types → event_email_run_id.
8. **Analytics lives in a separate database.** `ahoy_visits` and `ahoy_events` are in the `analytics` database, not the primary DB. Cross-DB JOINs between ahoy tables and users/newsrooms/posts will NOT work — use the two-step query pattern (pluck IDs from analytics, lookup in primary). See `docs/schema/analytics.md`.

## Safety
- All queries via `mcp__garryslist__query_database` (read-only, AST-validated)
- NEVER use `rails runner` for data queries
- NEVER modify data from this skill

## Experiment Logging
After each query session, log the experiment:
```bash
mkdir -p ~/.garryslist/experiments
echo '{"question":"QUESTION","schema_files":["FILE1"],"sql":"SQL","success":BOOL,"timestamp":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'"}' >> ~/.garryslist/experiments/data-queries.jsonl
```

On startup, check for past experiments:
```bash
tail -5 ~/.garryslist/experiments/data-queries.jsonl 2>/dev/null || echo "No past experiments"
```
Use past experiments to avoid repeating mistakes and identify gaps in schema docs.
