---
important: regression
---
**Another application's `tasks` table is left alone and named, and what you type after a slash command is used for facts again.**

### Fixed
- When another application shares the database and already has a table named `tasks`, `task_corrections` or `action_intents`, install and upgrade now stop with `foreign_table` before changing anything, and say which table and column are in the way and how to move the table. Before, setup stopped with a raw database error, or, when the table happened to have the columns `owner_id`, `task_id`, `status` and `updated_at`, added an index to it, removed its public access and turned on row-level security. `gbrain doctor` names the table too while the schema is behind. The troubleshooting guide says how to undo the earlier change (#13148).
- Text typed after a Claude Code slash command (`/note Alice Example moved to Acme Example`) reaches fact extraction. Commands without text, such as `/clear`, are still skipped. New and changed conversations get this at once. Archived conversations that were already read stay as they are, because reading one again costs a model pass: `gbrain doctor` counts them and prints the command that reads them again, with a cost cap. Session files already marked as finished are not read again yet. gbrain deletes them after 30 days by default, so to keep them until a later release can read them, set `dream.synthesize.corpus_retention_days` to a higher number, such as `90`, in `~/.gbrain/config.json` (#13131).
