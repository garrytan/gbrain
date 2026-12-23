import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// A pinned question can carry the period it is about (`since`, `until`), kept as written so a relative bound such as
// 30d is worked out at each refresh. Existing pins stay unbounded. Canonical DDL: src/core/questions/schema.ts.
export const v361: Migration = {
  version: 361,
  name: 'pinned_question_period',
  idempotent: true,
  sql: `
ALTER TABLE pinned_questions ADD COLUMN IF NOT EXISTS since TEXT;
ALTER TABLE pinned_questions ADD COLUMN IF NOT EXISTS until TEXT;
`,
};
