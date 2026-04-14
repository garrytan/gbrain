# structure.sql — Decision Tree

⚠️ **THIS HAS BROKEN PRODUCTION THREE TIMES (PRs #404, #472, #558).** Do not skim this. Do not skip the first check.

**MANDATORY before ANY `git checkout` of `db/structure.sql`.**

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

## How to read the diff — it's obvious if you look

- `+CREATE TABLE public.bundle_merge_groups` → new table from your migration. **REAL.**
- `+    merged_into_id bigint` → new column from your migration. **REAL.**
- `-ARRAY['sent'::character varying]` / `+ARRAY[('sent'::character varying)::text]` → Postgres version syntax. **COSMETIC.**
- If you see REAL changes, commit. If you only see cosmetic, investigate why (usually a prior commit forgot to include structure.sql — regenerate with `bin/rails db:migrate`).

## Rebase rule

`structure.sql` is a generated file — never hand-merge it. On conflict: `git checkout origin/main -- db/structure.sql`, then **always** run `bin/rails db:migrate` to regenerate it from the actual DB with all migrations (main's + branch's) applied. Commit the result. Skipping the migrate step causes CI to fail with "Migrations are pending." (This caused a production-impacting miss on PR #404.)
