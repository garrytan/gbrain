import type { Migration } from './types.ts';

// When links began to say whether only text that not everybody reads states them (closed-mark.ts). Until a page has been
// read again, readers other than the owner go by the text stored beside its links; the next mention pass has the pages
// that hold such text read again (mentions/pass.ts). One config row and no page: a brain without pages needs none.
export const v365: Migration = {
  version: 365,
  name: 'links_marked_since',
  idempotent: true,
  sql: `
    INSERT INTO config (key, value)
      SELECT '_internal.links_marked_since', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      WHERE EXISTS (SELECT 1 FROM pages)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
  `,
};
