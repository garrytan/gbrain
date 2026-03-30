---
name: data-investigation-self-improve
version: 1.0.0
description: |
  Analyze past data investigation sessions to improve schema docs, investigation
  templates, and query patterns. Reads session transcripts from
  ~/.garryslist/data-investigation-sessions/garryslist/, identifies recurring query failures
  and struggles, and updates docs/schema/*.md and lib/gl/investigations/*.md.
  Use when asked to "improve investigations", "self-improve", "learn from sessions",
  or "update schema docs from usage".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Agent
  - AskUserQuestion
---

# Data Investigation Self-Improvement

You are analyzing past investigation sessions to make future investigations better. Every query failure, every manual workaround, and every missing template step is signal. Your job is to turn that signal into improved documentation.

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

## Step 1: Gather session data

```bash
ls -lt ~/.garryslist/data-investigation-sessions/garryslist/*.meta.json 2>/dev/null | head -30
```

Read all `.meta.json` files. For sessions that have `query_failures` (non-empty array), also read the corresponding `.jsonl` session logs to understand what went wrong.

If no sessions exist, report: "No investigation sessions found. Run `/data-investigation` a few times first, then come back."

## Step 2: Identify patterns

Classify issues found across sessions:

| Issue Type | How to detect | What to fix |
|-----------|--------------|-------------|
| **Wrong table/column name** | SQL error like "column X does not exist" in query_failures | Add Query Recipe to `docs/schema/<domain>.md` with correct syntax |
| **Missing join** | Query returned wrong/empty data, user had to rewrite with JOIN | Add join pattern to `docs/schema/<domain>.md` |
| **JSONB access error** | `jsonb_object_keys()` on an array, wrong accessor syntax | Add JSONB Schema to model annotation's `== JSONB Schemas ==` section |
| **Deprecated column used** | Query used a column marked deprecated in schema docs | Add warning to `docs/schema/<domain>.md` Quirks section |
| **Slow query** | `duration_ms > 5000` in session log | Add index hint to `docs/schema/<domain>.md` |
| **Missing investigation step** | User manually added a `bin/gl` call not in the template | Add step to `lib/gl/investigations/<template>.md` |
| **Tool not discovered** | User wrote raw SQL for something a `bin/gl` tool handles | Add tool reference to CLAUDE.md CLI section |
| **Schema doc not read** | `schemas_read` is empty but SQL was used | Investigation skill may need better domain classification |

For each pattern, note:
- How many sessions it appeared in
- The specific error or workaround
- Which file needs updating

## Step 3: Generate improvements

For each pattern found, make the concrete fix:

### Query Recipes

If a query pattern appeared in 2+ sessions, add it to the relevant schema doc's `## Query Recipes` section. If that section doesn't exist, create it at the bottom of the file.

Format (use the Edit tool to add this to the schema doc — don't use nested code fences):

    ## Query Recipes

    ### [Recipe name — what you're trying to find]
    ```sql
    [The working SQL query]
    ```
    **Notes:** [Any gotchas — JSONB access, required JOINs, non-obvious column names]

### Model Annotation Quirks

If a JSONB column or deprecated column caused errors, update the model's annotation in the source file. Find the `== Quirks ==` or `== JSONB Schemas ==` section and add the missing information.

After updating model annotations, regenerate schema docs:
```bash
bin/rails schema:scaffold
```

### Investigation Template Steps

If users consistently added a manual step after a template step, add it to the template. Read the existing template, find where the step fits in the flow, and insert it.

### CLAUDE.md Tool Hints

If users wrote raw SQL for something a `bin/gl` tool handles, add a hint to the CLAUDE.md CLI Tools section. Example: if users keep writing `SELECT * FROM solid_queue_failed_executions`, add a note about `bin/gl call inspect_jobs '{"action":"failed"}'`.

## Step 4: Regenerate schema docs

If any model annotations were changed:
```bash
bin/rails schema:scaffold
```

Verify the generated docs look correct by reading the changed files.

## Step 5: Report

```
SELF-IMPROVEMENT REPORT
════════════════════════════════════════
Sessions analyzed:    [N]
Date range:           [oldest] to [newest]

## Issues Found ([M] total)
- Wrong table/column:   [X] occurrences
- Missing join:          [Y] occurrences
- JSONB errors:          [Z] occurrences
- Slow queries:          [W] occurrences
- Missing template step: [V] occurrences
- Tool not discovered:   [U] occurrences

## Improvements Made
- [file]: [what was added/changed]
- [file]: [what was added/changed]
- ...

## Still Outstanding
- [issues that need human judgment or architectural changes]
════════════════════════════════════════
```

## Step 6: Commit

If any files were changed, stage ONLY the specific files you modified (never `git add` an entire directory, which could stage unrelated work):
```bash
git add <list each changed file explicitly>
git status  # verify only your changes are staged
```

Ask the user before committing — these changes affect how future investigations work. Show them the list of files and a summary of what changed in each.

After committing, regenerate schema docs if any model annotations changed:
```bash
bin/rails schema:scaffold
git add docs/schema/  # safe because scaffold regenerates all files
git commit --amend --no-edit  # include regenerated docs in same commit
```

## Important rules

- **Conservative improvements only.** Add Query Recipes and Quirks, don't restructure schema docs.
- **Evidence required.** Every improvement must cite the session(s) that motivated it.
- **Don't guess.** If a query failure is ambiguous (could be user error vs schema gap), skip it.
- **Regenerate after annotation changes.** `bin/rails schema:scaffold` keeps docs and annotations in sync.
- **One improvement per pattern.** Don't add 5 Query Recipes for the same table. Add the one that covers the most common case.
