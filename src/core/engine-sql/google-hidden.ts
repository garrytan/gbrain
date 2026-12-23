import { EXACT_AUTHOR_MARK } from '../persistence/content-author-schema.ts';

/** The SQL side of google/hidden-pages.ts: the record a Google sync keeps of a page it hid. A leaf, so engine SQL can use it. */
export const GOOGLE_HIDDEN_OP = 'google-hidden-page';

/** SQL: `alias` (a `pages` row) is still the soft delete its open record was made for. */
export const googleHiddenRecordSql = (alias: string, record = 'ghp'): string => `${record}.op = '${GOOGLE_HIDDEN_OP}' AND ${record}.fingerprint = ${alias}.id::text
  AND ${alias}.deleted_at = (${record}.completed_keys->0->>'deleted_at')::timestamptz`;

/** SQL: `alias` (a `pages` row) is a page a Google sync hid. */
export const googleHiddenPageSql = (alias: string): string => `EXISTS (SELECT 1 FROM op_checkpoints ghp WHERE ${googleHiddenRecordSql(alias)})`;

/** SQL: `alias` (a `pages` row) is a hidden page that stays stored: its item is still there upstream, or it holds something a person added. */
export const googleKeptPageSql = (alias: string): string => `EXISTS (SELECT 1 FROM op_checkpoints ghp WHERE ${googleHiddenRecordSql(alias)} AND ghp.completed_keys->0->>'removed_at' IS NULL)`;

/**
 * Frontmatter of a page whose readers a hiding sync set aside: `readable_by` lets nobody in, or the owner alone, so an
 * older gbrain on the same database, which does not know the page is hidden, shows it to nobody else. The list it had is
 * in the record, under `readers`, and this key names the record it is in. A page that still has the key once
 * `openFrontmatterSql` read it has lost that list, and stays closed.
 */
export const READERS_ASIDE = 'readers_set_aside';

/**
 * The closed list names this reader too, with the value of the key. No member has the name, and it tells gbrain's list from
 * one a person chose, the owner alone included: the key counts only while the list has it, so a person's list always wins.
 */
export const ASIDE_READER = 'member:set-aside.';

const READERS = "ghp.completed_keys->0->'readers'";

/**
 * SQL: the frontmatter of `alias` (a `pages` row) with the readers it had before a sync hid it. A list someone changed
 * since then wins over the kept one. Without a complete record the page keeps the closed list and the key.
 */
export const openFrontmatterSql = (alias: string): string => {
  const fm = `${alias}.frontmatter`;
  return `(CASE WHEN ${fm}->'${READERS_ASIDE}' IS NULL THEN ${fm}
    WHEN (${fm}->'readable_by' @> to_jsonb('${ASIDE_READER}' || (${fm}->>'${READERS_ASIDE}'))) IS NOT TRUE THEN ${fm} - '${READERS_ASIDE}' ELSE COALESCE((
    SELECT CASE WHEN ${fm}->'readable_by' IS DISTINCT FROM ${READERS}->'closed' THEN ${fm} - '${READERS_ASIDE}'
        WHEN ${READERS}->>'listed' = 'true' THEN (${fm} - '${READERS_ASIDE}') || jsonb_build_object('readable_by', ${READERS}->'kept')
        ELSE ${fm} - '${READERS_ASIDE}' - 'readable_by' END
      FROM op_checkpoints ghp WHERE ghp.op = '${GOOGLE_HIDDEN_OP}' AND ghp.fingerprint = ${alias}.id::text AND ${READERS}->'token' = ${fm}->'${READERS_ASIDE}'
        AND jsonb_typeof(${READERS}->'closed') = 'array' AND (${READERS}->'listed' = 'false'::jsonb OR (${READERS}->'listed' = 'true'::jsonb AND jsonb_typeof(${READERS}->'kept') IN ('array', 'string')))
    ), ${fm}) END)`;
};

/** SQL: the record `record` holds the readers of `alias`, hidden or not, which are not back on it yet. */
export const readersAsideSql = (alias: string, record: string): string =>
  `(${record}.fingerprint = ${alias}.id::text AND ${alias}.frontmatter->'${READERS_ASIDE}' = ${record}.completed_keys->0->'readers'->'token')`;

/** SQL assignment: the page keeps its recorded author when only gbrain's own frontmatter changes. */
export const KEEP_AUTHOR_SQL = (alias: string): string => `content_author_hash = CASE WHEN ${alias}.content_author IS NOT NULL AND ${alias}.content_author_hash = ${alias}.content_hash THEN '${EXACT_AUTHOR_MARK}' ELSE ${alias}.content_author_hash END`;
