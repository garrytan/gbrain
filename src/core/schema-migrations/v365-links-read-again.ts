import type { Migration } from './types.ts';

// Every stored link is due to be read again once (link-extraction-watermark.ts), so it says whether only text that not
// everybody reads states it. Until its page has been read, readers other than the owner go by the text stored beside
// it (closed-mark.ts). Two config rows and no page: a brain without pages needs neither.
export const v365: Migration = {
  version: 365,
  name: 'links_read_again',
  idempotent: true,
  sql: `
    INSERT INTO config (key, value)
      SELECT k.key, to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      FROM (VALUES ('_internal.links_marked_since'), ('_internal.link_extraction_generation')) AS k(key)
      WHERE EXISTS (SELECT 1 FROM pages)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
  `,
};
