# /data — Query the Garry's List data model

Answer data questions using schema docs, model annotations, and SQL queries.
Read-only. Safe to run anytime. High frequency.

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

Use `$GL_CMD` as shorthand in all commands below (e.g., `$GL_CMD sql "SELECT ..."`).

## Workflow

### 1. UNDERSTAND the question
- Read `docs/schema/index.md` to identify the relevant domain file(s)
- For conceptual questions, start with `docs/schema/HOW_DATA_WORKS.md`

### 2. EXPLORE the schema
- Read the relevant `docs/schema/{domain}.md` file(s)
- For deep single-model detail: `bin/gl schema <Model>` (outputs annotations, columns, associations, quirks)
- Check the Query Recipes section in domain docs for pre-built SQL

### 3. QUERY the database
- Build SQL using query recipes + join patterns from docs
- Execute via `$GL_CMD sql "SELECT ..."` (read-only, AST-validated, 100-row cap, 10s timeout)
- For large result export: `$GL_CMD call export_csv '{"query": "SELECT ..."}'`

### 4. INTERPRET results
- Present results with context (what the numbers mean, not just the numbers)
- Note any data quirks relevant to the result (three-state booleans, denormalized fields, etc.)
- Suggest follow-up queries if the question leads to deeper analysis

### 5. DB INSPECTION FALLBACK
When docs/schema are unclear or incomplete, query the database directly:
- `bin/gl sql "SELECT DISTINCT status FROM memberships"` — discover actual enum values
- `bin/gl sql "SELECT DISTINCT jsonb_object_keys(metadata) FROM posts WHERE metadata IS NOT NULL LIMIT 100"` — discover JSONB keys
- `bin/gl sql "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'users'"` — full schema
- For production insights: `bin/gl --prod sql "..."` (read-only proxy)
- Always prefer docs first, DB inspection second

## Key Gotchas (memorize these)

1. **User.verified? is NOT a column.** Join memberships WHERE status = 'active'.
2. **Post body is ActionText.** JOIN action_text_rich_texts ON record_type = 'Post'.
3. **Three-state booleans:** garrylist_worthy, post_worthy — nil = unevaluated, not false.
4. **Non-standard FKs:** author_id, writer_id, approved_by_id, blocked_by_id, created_by_id, posted_by_id all → users.
5. **Denormalized:** view_count, view_count_7d, median_time_on_page on posts — may be stale.
6. **Merge chains:** content_bundles.merged_into_id forms chains. Follow to canonical.
7. **Email type determines associations:** digest → digest_run_id, event types → event_email_run_id.

## Safety
- All queries via `bin/gl sql` (read-only, AST-validated)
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
