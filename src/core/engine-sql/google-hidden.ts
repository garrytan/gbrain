import { EXACT_AUTHOR_MARK } from '../persistence/content-author-schema.ts';

/** The SQL side of google/hidden-pages.ts: the record a Google sync keeps of a page it hid. A leaf, so engine SQL can use it. */
export const GOOGLE_HIDDEN_OP = 'google-hidden-page';

/** SQL: `alias` (a `pages` row) is still the soft delete its open record was made for. */
export const googleHiddenRecordSql = (alias: string, record = 'ghp'): string => `${record}.op = '${GOOGLE_HIDDEN_OP}' AND ${record}.fingerprint = ${alias}.id::text
  AND ${alias}.deleted_at = (${record}.completed_keys->0->>'deleted_at')::timestamptz`;

/** SQL: `alias` (a `pages` row) is a page a Google sync hid. */
export const googleHiddenPageSql = (alias: string): string => `EXISTS (SELECT 1 FROM op_checkpoints ghp WHERE ${googleHiddenRecordSql(alias)})`;

/**
 * Frontmatter of a page whose readers a hiding sync set aside: `readable_by` is empty (or the owner alone), so an older
 * gbrain on the same database, which does not know the page is hidden, shows it to nobody else. The list it had is in the
 * record, under `readers`, and this key names the record it is in. A page that still has the key once `openFrontmatterSql`
 * read it has lost that list, and stays closed.
 */
export const READERS_ASIDE = 'readers_set_aside';

const READERS = "ghp.completed_keys->0->'readers'";

/**
 * SQL: the frontmatter of `alias` (a `pages` row) with the readers it had before a sync hid it. A list someone changed
 * since then wins over the kept one. Without a complete record the page keeps the empty list and the key.
 */
export const openFrontmatterSql = (alias: string): string => {
  const fm = `${alias}.frontmatter`;
  return `(CASE WHEN ${fm}->'${READERS_ASIDE}' IS NULL THEN ${fm} ELSE COALESCE((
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

type Raw = { executeRaw<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> };

/** A stored page as its restore or replacement sees it: with the readers it had before a sync hid it. */
export async function withOpenReaders<S extends { page: { id: number; deleted_at?: unknown; frontmatter: Record<string, unknown> } } | null>(engine: Raw, snapshot: S): Promise<S> {
  if (snapshot?.page.deleted_at == null || snapshot.page.frontmatter[READERS_ASIDE] === undefined) return snapshot;
  const [row] = await engine.executeRaw<{ frontmatter: unknown }>(`SELECT ${openFrontmatterSql('p')} AS frontmatter FROM pages p WHERE p.id = $1`, [snapshot.page.id]);
  if (!row) return snapshot;
  return { ...snapshot, page: { ...snapshot.page, frontmatter: (typeof row.frontmatter === 'string' ? JSON.parse(row.frontmatter) : row.frontmatter) as Record<string, unknown> } };
}

/** For the receipt of a restored page whose list of readers is lost: it stays closed until the owner sets one. */
export const readersLostNotice = (page: { deleted_at?: unknown; frontmatter: Record<string, unknown> }, at: { source_id: string; slug: string }): { readers_lost?: { message: string } } =>
  page.deleted_at == null || page.frontmatter[READERS_ASIDE] === undefined ? {} : { readers_lost: { message: `The list of readers ${at.slug} had could not be read, so it stays closed to everyone but the brain's owner. ${setReadersHint(at.source_id, at.slug)}` } };

/** The command that sets who may read a page. */
export const setReadersHint = (sourceId: string, slug: string): string =>
  `To say who may read it: gbrain repair visibility --source ${sourceId} --slug ${slug} --readers <members, or none for everyone>.`;

/** Puts the readers back on a page that is restored without being written again. */
export async function putReadersBack(tx: Raw, pageId: number): Promise<void> {
  await tx.executeRaw(`UPDATE pages p SET frontmatter = ${openFrontmatterSql('p')}, ${KEEP_AUTHOR_SQL('p')} WHERE p.id = $1 AND p.frontmatter->'${READERS_ASIDE}' IS NOT NULL`, [pageId]);
}
