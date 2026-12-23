/**
 * The saved pages of one Gmail thread, and the record of the ones a sync hid.
 *
 * A Google sync takes a page away in one of three ways.
 * - Its item is still there upstream (mail in Gmail, no page any more): the page is soft-deleted and kept, and comes back
 *   with its additions when the thread gets a page again.
 * - Its item is gone and a person added something to it: soft-deleted and kept (`gone_at`) until the owner restores or
 *   purges it. A contact page is purged a retention window later all the same (`removed_at`).
 * - Its item is gone and nothing was added: erased at once without the managed writer, and purged a retention window
 *   later with it (`removed_at`), unless the item comes back first. A page with limits of its own always gets that window.
 *
 * The record is one `op_checkpoints` row per page, open while the page keeps the recorded `deleted_at`. While it is open
 * a purge by age leaves the page alone, and it reads as missing over MCP, `include_deleted` or not, except to the owner.
 * An older gbrain on the same database does not ask the record, so the page's list of readers is set aside in it too and
 * comes back with the page (`openFrontmatterSql`).
 */
import type { BrainEngine } from '../engine.ts';
import { FACTS_FENCE_BEGIN } from '../facts-fence.ts';
import { textWriteSql } from '../facts/file-body-guard.ts';
import { NON_TEXT_FRONTMATTER_KEYS_SQL } from '../persistence/content-author-schema.ts';
import { TRUST_TIERS } from '../trust/tier.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from '../facts/audit-sources.ts';
import { TAKES_FENCE_BEGIN } from '../takes-fence.ts';
import { hasExcludedGmailPageLabel, isExcludedGmailMessage, type GmailThreadData } from './types.ts';
import { pageLabelIds } from './loops-exclusion.ts';
import { ruleCovers, ruleCoversSql } from '../access/folder-rules.ts';
import { withFrontmatterLine, withStoredAccess } from './google-render.ts';
import { NOBODY, normalizeReaders } from '../access/principals.ts';
import { memberIdentity } from '../access/members.ts';
import { readersOwner } from '../access/owner.ts';
import { parseMarkdown } from '../markdown.ts';
import { OWN_TEXT_BEGIN, ownTextOf, untouchedRenderSql } from './own-text.ts';
import { materializedSnapshot } from '../persistence/segmented-apply.ts';
import { SYNC_DELETE_TOMBSTONE_OP } from '../persistence/sync-delete-tombstones.ts';
import { ASIDE_READER, GOOGLE_HIDDEN_OP, googleHiddenPageSql, googleHiddenRecordSql, KEEP_AUTHOR_SQL, openFrontmatterSql, READERS_ASIDE } from '../engine-sql/google-hidden.ts';

/**
 * A record is stamped far ahead: an older gbrain on the same database deletes any record it does not know that was not
 * touched for a week, and the page would then be purged and readable. `purgeStaleCheckpoints` deletes it once its page
 * is no longer hidden.
 */
const KEPT_UNTIL = "now() + interval '100 years'";

/**
 * An older gbrain on the same database does not know these records and would purge the page 72 hours after it was hidden.
 * It does leave a page alone that has a `sync-delete-tombstone` record, so every page whose mail is in Gmail has one too.
 * It stays when the mail leaves Gmail later: this gbrain purges the page then, by its own record.
 */
async function keepFromOlderPurge(exec: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: string[]): Promise<void> {
  await exec.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT '${SYNC_DELETE_TOMBSTONE_OP}', p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id, 'slug', p.slug, 'source_path', p.source_path, 'deleted_at', p.deleted_at)), now()
      FROM pages p JOIN op_checkpoints ghp ON ${googleHiddenRecordSql('p')} WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ghp.completed_keys->0->>'removed_at' IS NULL
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()
      WHERE op_checkpoints.completed_keys->0->>'deleted_at' IS DISTINCT FROM EXCLUDED.completed_keys->0->>'deleted_at'`, [sourceId, slugs]);
}

/**
 * SQL: extract-conversation-facts wrote the fact `f` and nobody confirmed it, decided on it, or linked it to a person since: these change the row in
 * place, and a link leaves a note in its context. The source alone does not tell, since it is free text of whoever saved a fact; the session does too.
 */
const EXTRACTED_SQL = `(starts_with(f.source, '${CONVERSATION_FACTS_SOURCE_PREFIX}') AND starts_with(COALESCE(f.source_session, ''), '${CONVERSATION_FACTS_SOURCE_PREFIX}:')
      AND f.trust_tier <> 'user_confirmed' AND NOT COALESCE(f.write_origin ? 'owner_decision', false)
      AND COALESCE(f.context, '') !~ 'relinked from |promoted from candidate |owner entity moved')`;

/**
 * SQL: the nightly run put the entry `te` of an ended event on the page `p`, and its event page still is what that run wrote: it has the hash the run
 * recorded, as the run itself asks before it takes an event back. A purge of `p` takes the pages made from it along, so an event page somebody changed keeps `p`.
 */
const NIGHTLY_ENTRY_SQL = `EXISTS (SELECT 1 FROM pages ev JOIN chronicle_page_state c ON ev.content_hash = ANY(c.event_hashes) WHERE ev.id = te.event_page_id AND c.source_id = p.source_id AND c.page_id = p.id)`;

/**
 * SQL: someone wrote to `p` with gbrain, and a field gbrain stamps (`captured_at`, ...) holds something else than its stamp. The recorded author of the
 * text does not tell, since it leaves these fields out. `readsAsStamp` in connectors/page-file-removal.ts asks the same of a file.
 */
const STAMP_WORDS_SQL = `(EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(p.frontmatter) = 'object' THEN p.frontmatter ELSE '{}'::jsonb END) k
      WHERE k.key = ANY(${NON_TEXT_FRONTMATTER_KEYS_SQL}) AND COALESCE(k.value#>>'{}', '') <> '' AND NOT CASE k.key
        WHEN 'atoms_scan_hash' THEN k.value#>>'{}' ~ '^[0-9a-f]+$' WHEN 'trust_tier' THEN k.value#>>'{}' IN (${TRUST_TIERS.map((tier) => `'${tier}'`).join(', ')})
        ELSE k.key IN ('captured_at', 'ingested_at') AND k.value#>>'{}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ][0-9]{2}:[0-9]{2}[0-9:.]* ?(Z|[+-][0-9]{2}:?[0-9]{2})?)?$' END)
    AND EXISTS (SELECT 1 FROM persistence_requests r WHERE ${textWriteSql('r', 'p')}))`;

/**
 * SQL: the page `p` holds something its connector does not write: a fact, a take, a dated entry, a tag, a link or an attached file, or text another writer saved, carried by a later render or not.
 * What gbrain made from the page itself does not count while nobody touched it: the entry of an ended event, and what extract-conversation-facts wrote.
 */
const ADDED_SQL = `((p.content_author IS DISTINCT FROM 'connector:google' AND NOT ${untouchedRenderSql('p')}) OR ${STAMP_WORDS_SQL}
  OR CASE WHEN p.body_storage = 'segmented' THEN p.body_flags->>'has_protected' IS DISTINCT FROM 'false' ELSE strpos(p.compiled_truth, '${FACTS_FENCE_BEGIN}') > 0 OR strpos(p.compiled_truth, '${TAKES_FENCE_BEGIN}') > 0 OR strpos(p.compiled_truth, '${OWN_TEXT_BEGIN}') > 0 END
  OR btrim(COALESCE(p.timeline, p.timeline_lead, '')) <> ''
  OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND NOT ${EXTRACTED_SQL})
  OR EXISTS (SELECT 1 FROM takes tk WHERE tk.page_id = p.id) OR EXISTS (SELECT 1 FROM timeline_entries te WHERE te.page_id = p.id AND NOT ${NIGHTLY_ENTRY_SQL})
  OR EXISTS (SELECT 1 FROM tags t WHERE t.page_id = p.id AND t.tag_source IS DISTINCT FROM 'frontmatter')
  OR EXISTS (SELECT 1 FROM links l WHERE p.id IN (l.from_page_id, l.to_page_id) AND l.link_source = 'manual')
  OR EXISTS (SELECT 1 FROM files fl WHERE fl.page_id = p.id) OR EXISTS (SELECT 1 FROM files fl WHERE fl.page_id IS NULL AND fl.page_slug = p.slug AND COALESCE(fl.source_id, p.source_id) = p.source_id))`;

/** SQL: how the record of the hidden page `p` says that its item is gone upstream: `gone_at` keeps a page that holds something a person added until the owner purges it, `removed_at` lets the purge have it. */
// A contact has `removed_at` either way: its address is a name, and the next contact of that name could take a kept page over (#13087).
const GONE_SQL = `jsonb_build_object(CASE WHEN ${ADDED_SQL} AND p.frontmatter->>'google_contact_id' IS NULL THEN 'gone_at' ELSE 'removed_at' END, now())`;

/**
 * SQL: the readers of `p` for its record. `closed` is what the page gets instead: the owner ($4) alone when he could read
 * it, so nobody gains access, else nobody. When an earlier list is lost already, the page is closed under the same token
 * and its record says nothing about the list, so it stays lost.
 */
const ASIDE_SQL = `(SELECT CASE WHEN jsonb_typeof(o.fm) IS DISTINCT FROM 'object' THEN '{}'::jsonb
    ELSE jsonb_build_object('readers', jsonb_build_object('token', o.token,
      'closed', CASE WHEN $4::text IS NOT NULL AND (o.fm->'readable_by' IS NULL OR gbrain_access_readers(o.fm) && $5::text[]) THEN jsonb_build_array('member:' || $4::text) ELSE '[]'::jsonb END || to_jsonb('${ASIDE_READER}' || o.token))
      || CASE WHEN o.fm->'${READERS_ASIDE}' IS NOT NULL THEN '{}'::jsonb ELSE jsonb_build_object('listed', o.fm->'readable_by' IS NOT NULL, 'kept', o.fm->'readable_by') END) END
  FROM (SELECT q.fm, COALESCE(q.fm->>'${READERS_ASIDE}', gen_random_uuid()::text) AS token FROM (SELECT ${openFrontmatterSql('p')} AS fm) q) o)`;

/** The brain's owner, and what a list of readers can call him. */
async function ownerNames(engine: BrainEngine): Promise<{ owner: string | null; names: string[] }> {
  const { owner } = await readersOwner(engine);
  return { owner, names: owner ? [`member:${owner}`, ...await memberIdentity(engine, owner).then((m) => m.identity, () => [])] : [] };
}

/** Runs a change of gbrain's own fields without losing who wrote the page's text, which still tells a person's text from a render when the item goes later. */
export async function keepingOrigins<T>(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: string[], change: () => Promise<T>): Promise<T> {
  const origins = await tx.executeRaw<{ id: number | string; origin: string }>('SELECT id, write_origin::text AS origin FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND write_origin IS NOT NULL', [sourceId, slugs]);
  const result = await change();
  await tx.executeRaw('UPDATE pages p SET write_origin = o.origin::jsonb FROM unnest($1::bigint[], $2::text[]) AS o(id, origin) WHERE p.id = o.id', [origins.map((o) => Number(o.id)), origins.map((o) => o.origin)]);
  return result;
}

/** Records the pages a Google sync soft-deleted in this transaction (`deleted_at = now()`), contacts and calendar events included. `keep`: the item is still there upstream. */
export async function recordHiddenGooglePages(tx: BrainEngine, sourceId: string, slugs: string[], keep: boolean): Promise<void> {
  if (slugs.length === 0) return;
  const { owner, names } = await ownerNames(tx);
  await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT '${GOOGLE_HIDDEN_OP}', p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'slug', p.slug, 'deleted_at', p.deleted_at)
        || CASE WHEN $3::boolean THEN '{}'::jsonb ELSE ${GONE_SQL} END || ${ASIDE_SQL}), ${KEPT_UNTIL}
      FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at = now()
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = EXCLUDED.updated_at`, [sourceId, slugs, keep, owner, names]);
  await keepingOrigins(tx, sourceId, slugs, () => tx.executeRaw(`UPDATE pages p SET ${KEEP_AUTHOR_SQL('p')},
      frontmatter = p.frontmatter || jsonb_build_object('readable_by', ghp.completed_keys->0->'readers'->'closed', '${READERS_ASIDE}', ghp.completed_keys->0->'readers'->'token')
    FROM op_checkpoints ghp WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NOT DISTINCT FROM now() AND ${googleHiddenRecordSql('p')} AND ghp.completed_keys->0->'readers' IS NOT NULL`, [sourceId, slugs]));
  await keepFromOlderPurge(tx, sourceId, slugs);
}

/** The mail of these hidden pages has left Gmail: they are purged a retention window after it was first seen gone, unless they hold something a person added. */
export async function releaseHiddenGmailPages(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: string[]): Promise<void> {
  if (slugs.length === 0) return;
  await engine.executeRaw(`UPDATE op_checkpoints ghp SET completed_keys = jsonb_build_array(ghp.completed_keys->0 || ${GONE_SQL}), updated_at = ${KEPT_UNTIL}
     FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ${googleHiddenRecordSql('p')} AND COALESCE(ghp.completed_keys->0->>'removed_at', ghp.completed_keys->0->>'gone_at') IS NULL`, [sourceId, slugs]);
}

/**
 * The mail of these hidden pages is in Gmail (again): a purge by age leaves them alone. Locks the page rows first,
 * as the purge does before it asks for the holds, so a purge that runs meanwhile sees this hold or is done.
 */
export async function holdHiddenGmailPages(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: string[]): Promise<void> {
  if (slugs.length === 0) return;
  await engine.executeRaw(`WITH held AS MATERIALIZED (SELECT id, deleted_at FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NOT NULL ORDER BY slug FOR UPDATE)
    UPDATE op_checkpoints ghp SET completed_keys = ghp.completed_keys #- '{0,removed_at}' #- '{0,gone_at}', updated_at = ${KEPT_UNTIL}
     FROM held p WHERE ${googleHiddenRecordSql('p')} AND COALESCE(ghp.completed_keys->0->>'removed_at', ghp.completed_keys->0->>'gone_at') IS NOT NULL`, [sourceId, slugs]);
  await keepFromOlderPurge(engine, sourceId, slugs);
}

/** SQL: the page `p` has limits of its own: a list of readers, `visibility: private`, or an access rule narrower than one over every page of its kind. */
const LIMITED_SQL = `(${openFrontmatterSql('p')}->'readable_by' IS NOT NULL OR p.frontmatter->>'visibility' = 'private'
  OR EXISTS (SELECT 1 FROM (SELECT source_id, prefix FROM access_rules UNION ALL SELECT source_id, prefix FROM access_pending_coverage) r
    WHERE r.source_id = p.source_id AND ${ruleCoversSql('p.slug', 'r.prefix')} AND NOT ${ruleCoversSql("(split_part(p.slug, '/', 1) || '/-')", 'r.prefix')}))`;

/**
 * Which of these pages a sync may erase at once: nothing a person added, so their item gone upstream leaves nothing to
 * keep. A page with limits is not one of them: mail that comes back from trash gets the limits of the hidden page. Locks the rows.
 */
export async function erasablePages(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: string[]): Promise<string[]> {
  if (slugs.length === 0) return [];
  const rows = await tx.executeRaw<{ slug: string; added: boolean }>(`SELECT p.slug, (${ADDED_SQL} OR ${LIMITED_SQL}) AS added FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) FOR UPDATE OF p`, [sourceId, slugs]);
  return rows.filter((row) => !row.added).map((row) => row.slug);
}

/** The database's time now, for `pagesKeptForAdditions`. */
export const databaseTime = async (engine: Pick<BrainEngine, 'executeRaw'>): Promise<string | undefined> =>
  (await engine.executeRaw<{ at: string }>('SELECT clock_timestamp()::text AS at'))[0]?.at;

/** The pages among `slugs` kept since `since` for what a person added, though their item is gone upstream. */
export async function pagesKeptForAdditions(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: string[], since: string | undefined): Promise<string[]> {
  if (slugs.length === 0 || !since) return [];
  const rows = await engine.executeRaw<{ slug: string }>(`SELECT p.slug FROM pages p JOIN op_checkpoints ghp ON ${googleHiddenRecordSql('p')}
    WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND (ghp.completed_keys->0->>'gone_at')::timestamptz >= $3::text::timestamptz ORDER BY p.slug`, [sourceId, slugs, since]);
  return rows.map((row) => row.slug);
}

/** The pages among `ids` a Gmail sync hid. */
export async function hiddenGooglePageIds(engine: Pick<BrainEngine, 'executeRaw'>, ids: readonly number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const rows = await engine.executeRaw<{ id: number | string }>(`SELECT p.id FROM pages p JOIN op_checkpoints ghp ON ${googleHiddenRecordSql('p')} WHERE p.id = ANY($1::bigint[])`, [[...ids]]);
  return new Set(rows.map((row) => Number(row.id)));
}

/** Page ids a purge by age leaves alone. It asks again in the transaction that deletes, since a sync can hold a page while a purge runs. */
export async function keptGooglePageIds(engine: Pick<BrainEngine, 'executeRaw'>, olderThanHours: number): Promise<number[]> {
  const rows = await engine.executeRaw<{ id: number | string }>(`SELECT p.id FROM op_checkpoints ghp JOIN pages p ON ${googleHiddenRecordSql('p')}
    WHERE ghp.completed_keys->0->>'removed_at' IS NULL OR (ghp.completed_keys->0->>'removed_at')::timestamptz >= now() - ($1 || ' hours')::interval`,
  [String(Math.max(0, Math.floor(olderThanHours)))]);
  return rows.map((row) => Number(row.id));
}

/** Whether a purge by age, about to delete this page, has to leave it alone. Locks the page row, so a hold set meanwhile is seen. */
export async function heldFromPurge(tx: Pick<BrainEngine, 'executeRaw'>, pageId: number, olderThanHours: number): Promise<boolean> {
  await tx.executeRaw('SELECT id FROM pages WHERE id = $1 FOR UPDATE', [pageId]);
  return (await keptGooglePageIds(tx, olderThanHours)).includes(pageId);
}

export interface ThreadPage {
  slug: string;
  source_path: string | null;
  type: string;
  frontmatter: unknown;
  /** `hidden`: soft-deleted by a sync. `deleted`: any other soft delete. */
  state: 'live' | 'hidden' | 'deleted';
  /** Holds something the mail does not: a fact, a take, a dated entry, a tag, a link or an attached file, or text another writer saved. */
  added: boolean;
  /** The access rules that cover it (a folder prefix or this one page). */
  rules: string[];
}

/** The path of a live event or contact page that has limits or holds something a person added, so that it stays there when a move or a rename would give it another one. */
export async function pathWithAdditions(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, path: string | null): Promise<string | null> {
  if (path === null) return null;
  const [row] = await engine.executeRaw<{ added: boolean }>(`SELECT (${ADDED_SQL} OR ${LIMITED_SQL}) AS added FROM pages p WHERE p.source_id = $1 AND p.source_path = $2 AND p.deleted_at IS NULL`, [sourceId, path]);
  return row?.added ? path : null;
}

/** Every stored page of one thread: live ones first, then hidden ones, newest first. */
export async function threadPages(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, threadId: string): Promise<ThreadPage[]> {
  return engine.executeRaw<ThreadPage & Record<string, unknown>>(
    `SELECT q.slug, q.source_path, q.type, q.frontmatter, q.state, q.added, q.rules FROM (
      SELECT p.id, p.slug, p.source_path, p.type, ${openFrontmatterSql('p')} AS frontmatter,
        CASE WHEN p.deleted_at IS NULL THEN 'live' WHEN ${googleHiddenPageSql('p')} THEN 'hidden' ELSE 'deleted' END AS state,
        ${ADDED_SQL} AS added,
        ARRAY(SELECT r.prefix FROM (SELECT prefix FROM access_rules WHERE source_id = $1 UNION ALL SELECT prefix FROM access_pending_coverage WHERE source_id = $1) r WHERE ${ruleCoversSql('p.slug', 'r.prefix')}) AS rules
        FROM pages p WHERE p.source_id = $1 AND p.type = 'email' AND p.frontmatter @> jsonb_build_object('thread_id', $2::text)) q
      ORDER BY CASE q.state WHEN 'live' THEN 0 WHEN 'hidden' THEN 1 ELSE 2 END, q.id DESC`,
    [sourceId, threadId]);
}

/**
 * The path a thread's page is written to: the one it already has, so losing its first message does not move it away from
 * its additions and the links to it. A page that shows a removed message and holds no additions is left behind for the
 * purge. When an access rule covers a page of the thread and not that path, the page every such rule covers is used.
 */
export function threadPagePath(pages: readonly ThreadPage[], rendered: string, thread: GmailThreadData): string {
  const own = pages.find((p) => p.state === 'live' && `${p.slug}.md` === rendered) ?? pages[0];
  const pathOf = (p: ThreadPage) => p.source_path ?? `${p.slug}.md`;
  const path = own && (own.added || !showsRemovedMail(own, thread)) ? pathOf(own) : rendered;
  if (!escapesRule(pages, path)) return path;
  const covered = [...own ? [own] : [], ...pages].find((p) => !escapesRule(pages, pathOf(p)));
  return covered ? pathOf(covered) : path;
}

/** Whether an access rule covers a stored page of the thread and not `path`. */
const escapesRule = (pages: readonly ThreadPage[], path: string): boolean =>
  pages.some((p) => p.rules.some((rule) => rule !== '' && !ruleCovers(path.slice(0, -'.md'.length), rule)));

/**
 * The thread's render for `path`, with the limits of every stored page of the thread, hidden ones too: mail that was
 * only on a closed page must not become readable on another one. Closed to every reader when an access rule covers one
 * of those pages and not `path`.
 */
export function withThreadAccess(markdown: string, path: string, pages: readonly ThreadPage[]): string {
  return withStoredAccess(markdown, escapesRule(pages, path) ? [...pages, { type: 'email', frontmatter: { visibility: 'private', readable_by: [] } }] : pages);
}

/** Frontmatter of a page whose address names a removed message, once a sync named it. */
const ADDRESS_MARK = 'address_names_removed_mail';

/**
 * A page that still shows part of a removed message: its subject in the `address`, or in the `text` a person changed, which
 * a sync keeps whole; `message` when that text holds the message itself, because the last render is not known. Only the
 * last is `closed`. `readers`: the list it had, null when it had none. `owner`: the brain's owner, when he can read it over MCP.
 */
export interface RemovedMailOnPage { source_id: string; slug: string; where: 'address' | 'text' | 'message'; closed: boolean; readers: string[] | null; owner: string | null }

const wholePage = async (engine: BrainEngine, slug: string, sourceId: string) =>
  (await materializedSnapshot(engine, await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true })))?.page ?? null;

/** Whether the subject in a page's address is in no message the thread still has. */
export function addressNamesRemovedMail(path: string, thread: GmailThreadData): boolean {
  const subject = /\/\d{4}-\d{2}-\d{2}-(.+)-[0-9a-f]{8}\.md$/.exec(path)?.[1];
  return subject !== undefined && subject !== 'no-subject' && !thread.messages.some((m) => !isExcludedGmailMessage(m.labelIds)
    && `-${m.subject.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.includes(`-${subject}`));
}

/**
 * What to do with a page that still shows part of a removed message. One that holds the message itself is closed to
 * everyone but the brain's owner, and to him too when the limits already in `markdown` (`withThreadAccess`) leave him out or
 * no owner is set. A subject in the address, or text a person changed, leaves the page as open as it was: the sync names it
 * once, and the owner decides.
 */
export async function closeForRemovedMail(engine: BrainEngine, sourceId: string, markdown: string, path: string, pages: readonly ThreadPage[], thread: GmailThreadData): Promise<{ markdown: string; found?: RemovedMailOnPage }> {
  const page = pages.find((p) => (p.source_path ?? `${p.slug}.md`) === path);
  const inAddress = addressNamesRemovedMail(path, thread);
  const own = page && showsRemovedMail(page, thread) ? await ownTextOf(engine, await wholePage(engine, page.slug, sourceId), parseMarkdown(markdown, path)) : { text: '', mixed: false };
  const inText = own.text !== '';
  if (!inAddress && !inText) return { markdown };
  const marked = inAddress ? withFrontmatterLine(markdown, ADDRESS_MARK, 'true') : markdown;
  const readers = normalizeReaders(parseMarkdown(markdown, path).frontmatter);
  if (!own.mixed && ((!inText && page && frontmatterOf(page)[ADDRESS_MARK]) || readers?.[0] === NOBODY)) return { markdown: marked };
  const { owner, names } = await ownerNames(engine);
  const ownerReads = owner !== null && (readers === null || readers.some((r) => names.includes(r)));
  const found = { source_id: sourceId, slug: path.slice(0, -'.md'.length), where: own.mixed ? 'message' as const : inText ? 'text' as const : 'address' as const, closed: own.mixed, readers, owner: ownerReads ? owner : null };
  return { markdown: own.mixed ? withFrontmatterLine(marked, 'readable_by', JSON.stringify(ownerReads ? [`member:${owner}`] : [])) : marked, found };
}

/** `showsRemovedMail`, or an older page that does not record which messages it shows. */
export function mayShowRemovedMail(page: Pick<ThreadPage, 'frontmatter'>, thread: GmailThreadData): boolean {
  return showsRemovedMail(page, thread) || !Array.isArray(frontmatterOf(page).message_ids);
}

export const frontmatterOf = (page: Pick<ThreadPage, 'frontmatter'>) =>
  (typeof page.frontmatter === 'string' ? JSON.parse(page.frontmatter) : page.frontmatter ?? {}) as Record<string, unknown>;

/** Whether the page still shows a message that has left the thread, or that sync no longer shows. */
export function showsRemovedMail(page: Pick<ThreadPage, 'frontmatter'>, thread: GmailThreadData): boolean {
  const fm = frontmatterOf(page);
  const present = new Set(thread.messages.filter((m) => !isExcludedGmailMessage(m.labelIds)).map((m) => m.id));
  if (hasExcludedGmailPageLabel(pageLabelIds(fm))) return true;
  if (Array.isArray(fm.message_ids)) return fm.message_ids.some((id) => !present.has(String(id)));
  return !present.has(String(fm.message_id)) || present.size < Number(fm.message_count ?? 0);
}
