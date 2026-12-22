/** The SQL side of google/hidden-pages.ts: the record a Google sync keeps of a page it hid. A leaf, so engine SQL can use it. */
export const GOOGLE_HIDDEN_OP = 'google-hidden-page';

/** SQL: `alias` (a `pages` row) is still the soft delete its open record was made for. */
export const googleHiddenRecordSql = (alias: string, record = 'ghp'): string => `${record}.op = '${GOOGLE_HIDDEN_OP}' AND ${record}.fingerprint = ${alias}.id::text
  AND ${alias}.deleted_at = (${record}.completed_keys->0->>'deleted_at')::timestamptz`;

/** SQL: `alias` (a `pages` row) is a page a Google sync hid. */
export const googleHiddenPageSql = (alias: string): string => `EXISTS (SELECT 1 FROM op_checkpoints ghp WHERE ${googleHiddenRecordSql(alias)})`;
