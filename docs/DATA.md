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
