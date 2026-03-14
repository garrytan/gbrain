# Data Patterns

**Purpose:** Schema design, storage patterns, and data layer guidance (Postgres, Redis, etc.).
**When to read:** Before adding columns, tables, or making schema/storage decisions.

## Arrays vs Join Tables

When storing collections of IDs, choose based on the data's purpose:

**Join tables** for operational data where referential integrity matters:
- `excluded_post_ids` → should be `story_post_exclusions(story_id, post_id)` with FK cascade
- If deleting the referenced record should invalidate the relationship, use a join table
- Answers: "what's true now?"

**Arrays** for analytics snapshots where historical accuracy matters:
- `wau_user_ids` on `retention_snapshots` — if a user is deleted, the week they were active should still reflect that count
- Historical data shouldn't change retroactively when records are deleted
- Answers: "what happened then?"

**Rule of thumb:** If the data answers "what's true now?" use a join table. If it answers "what happened then?" use an array.

## Schema Constraints

Use what the Rails migration DSL gives you — no custom SQL:

- **`null: false`** on columns that should always have a value (status columns, foreign keys, names)
- **`foreign_key: true`** on all `belongs_to` references
- **`index: true`** on columns you query/filter by (status columns used in scopes, foreign keys)
- **`default:`** for columns with a sensible initial value (e.g., `status` columns, counters, empty JSONB `{}`)
- **`dependent: :destroy`** (or `foreign_key: { on_delete: :cascade }`) when child records should be deleted with the parent — use when you're damn sure the associated data is meaningless without the parent record

Don't over-constrain. Rails validations handle most business rules fine. DB constraints are for preventing data that would be hard to detect or recover from.
