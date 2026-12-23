import type { Migration } from './types.ts';

// What the agent said about a pushed memory (src/core/context/memory-outcomes.ts), on the
// delivery's own context_volunteer_events row, so page purge, source delete and the 90-day
// prune remove the answer with the event. Nullable, no default and no backfill: the ALTER
// rewrites nothing, and an old row stays unknown. fact_id is written by nothing yet.
export const v361: Migration = {
  version: 361,
  name: 'volunteer_event_outcomes',
  idempotent: true,
  sql: `
      ALTER TABLE context_volunteer_events
        ADD COLUMN IF NOT EXISTS delivery_id TEXT,
        ADD COLUMN IF NOT EXISTS client_id TEXT,
        ADD COLUMN IF NOT EXISTS fact_id BIGINT,
        ADD COLUMN IF NOT EXISTS outcome TEXT CHECK (outcome IN ('used','knew','no_change','outdated')),
        ADD COLUMN IF NOT EXISTS outcome_at TIMESTAMPTZ;
    `,
};
