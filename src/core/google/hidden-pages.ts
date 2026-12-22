/**
 * The saved pages of one Gmail thread, and the record of the ones a sync hid.
 *
 * Gmail sync never erases a page it takes away: it soft-deletes it, so `gbrain restore` works and the page comes back
 * with its additions when the thread gets a page again. A soft-deleted page is normally purged after the retention
 * window. A page whose mail is still in Gmail has nothing to erase, so its record (`op_checkpoints`, one row per page,
 * open while the page keeps the recorded `deleted_at`) keeps the automatic purge off it. `removed_at` is when its mail
 * left Gmail: the page is purged a retention window after that, unless the mail comes back first. While the record is
 * open the page reads as missing over MCP, `include_deleted` or not, except to the owner. The contacts and calendar
 * sweeps hide their pages the same way, always with `removed_at`.
 */
import type { BrainEngine } from '../engine.ts';
import { FACTS_FENCE_BEGIN } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN } from '../takes-fence.ts';
import { hasExcludedGmailPageLabel, isExcludedGmailMessage, type GmailThreadData } from './types.ts';
import { pageLabelIds } from './loops-exclusion.ts';
import { ruleCovers, ruleCoversSql } from '../access/folder-rules.ts';
import { withFrontmatterLine, withStoredAccess } from './google-render.ts';
import { NOBODY, normalizeReaders } from '../access/principals.ts';
import { memberIdentity } from '../access/members.ts';
import { readersOwner } from '../access/owner.ts';
import { brainServes, brainShared } from '../access/serves.ts';
import { parseMarkdown } from '../markdown.ts';
import { ownTextOf, untouchedRenderSql } from './own-text.ts';
import { materializedSnapshot } from '../persistence/segmented-apply.ts';
import { SYNC_DELETE_TOMBSTONE_OP } from '../persistence/sync-delete-tombstones.ts';
import { GOOGLE_HIDDEN_OP, googleHiddenPageSql, googleHiddenRecordSql } from '../engine-sql/google-hidden.ts';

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

/** Records the pages a Google sync soft-deleted in this transaction (`deleted_at = now()`), contacts and calendar events included. */
export async function recordHiddenGooglePages(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: string[], mailInGmail: boolean): Promise<void> {
  if (slugs.length === 0) return;
  await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT '${GOOGLE_HIDDEN_OP}', p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'slug', p.slug, 'deleted_at', p.deleted_at)
        || CASE WHEN $3::boolean THEN '{}'::jsonb ELSE jsonb_build_object('removed_at', now()) END), ${KEPT_UNTIL}
      FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at = now()
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = EXCLUDED.updated_at`, [sourceId, slugs, mailInGmail]);
  await keepFromOlderPurge(tx, sourceId, slugs);
}

/** The mail of these hidden pages has left Gmail: they are purged a retention window after it was first seen gone. */
export async function releaseHiddenGmailPages(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: string[]): Promise<void> {
  if (slugs.length === 0) return;
  await engine.executeRaw(`UPDATE op_checkpoints ghp SET completed_keys = jsonb_set(ghp.completed_keys, '{0,removed_at}', to_jsonb(now())), updated_at = ${KEPT_UNTIL}
     FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ${googleHiddenRecordSql('p')} AND ghp.completed_keys->0->>'removed_at' IS NULL`, [sourceId, slugs]);
}

/** The mail of these hidden pages is in Gmail (again): the automatic purge leaves them alone. */
export async function holdHiddenGmailPages(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: string[]): Promise<void> {
  if (slugs.length === 0) return;
  await engine.executeRaw(`UPDATE op_checkpoints ghp SET completed_keys = ghp.completed_keys #- '{0,removed_at}', updated_at = ${KEPT_UNTIL}
     FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ${googleHiddenRecordSql('p')} AND ghp.completed_keys->0->>'removed_at' IS NOT NULL`, [sourceId, slugs]);
  await keepFromOlderPurge(engine, sourceId, slugs);
}

/** The pages among `ids` a Gmail sync hid. */
export async function hiddenGooglePageIds(engine: Pick<BrainEngine, 'executeRaw'>, ids: readonly number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const rows = await engine.executeRaw<{ id: number | string }>(`SELECT p.id FROM pages p JOIN op_checkpoints ghp ON ${googleHiddenRecordSql('p')} WHERE p.id = ANY($1::bigint[])`, [[...ids]]);
  return new Set(rows.map((row) => Number(row.id)));
}

/** Page ids the automatic purge leaves alone. It asks again in the transaction that deletes, since a sync can hold a page while a purge runs. */
export async function keptGooglePageIds(engine: Pick<BrainEngine, 'executeRaw'>, olderThanHours: number): Promise<number[]> {
  const rows = await engine.executeRaw<{ id: number | string }>(`SELECT p.id FROM op_checkpoints ghp JOIN pages p ON ${googleHiddenRecordSql('p')}
    WHERE ghp.completed_keys->0->>'removed_at' IS NULL OR (ghp.completed_keys->0->>'removed_at')::timestamptz >= now() - ($1 || ' hours')::interval`,
  [String(Math.max(0, Math.floor(olderThanHours)))]);
  return rows.map((row) => Number(row.id));
}

export interface ThreadPage {
  slug: string;
  source_path: string | null;
  type: string;
  frontmatter: unknown;
  /** `hidden`: soft-deleted by a sync. `deleted`: any other soft delete. */
  state: 'live' | 'hidden' | 'deleted';
  /** Holds something the mail does not: a fact, a take, a dated entry, a tag or a link, or text another writer saved. */
  added: boolean;
  /** The access rules that cover it (a folder prefix or this one page). */
  rules: string[];
}

/** Every stored page of one thread: live ones first, then hidden ones, newest first. */
export async function threadPages(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, threadId: string): Promise<ThreadPage[]> {
  return engine.executeRaw<ThreadPage & Record<string, unknown>>(
    `SELECT q.slug, q.source_path, q.type, q.frontmatter, q.state, q.added, q.rules FROM (
      SELECT p.id, p.slug, p.source_path, p.type, p.frontmatter,
        CASE WHEN p.deleted_at IS NULL THEN 'live' WHEN ${googleHiddenPageSql('p')} THEN 'hidden' ELSE 'deleted' END AS state,
        ((p.content_author IS DISTINCT FROM 'connector:google' AND NOT ${untouchedRenderSql('p')})
          OR CASE WHEN p.body_storage = 'segmented' THEN p.body_flags->>'has_protected' IS DISTINCT FROM 'false' ELSE strpos(p.compiled_truth, $3) > 0 OR strpos(p.compiled_truth, $4) > 0 END
          OR btrim(COALESCE(p.timeline, p.timeline_lead, '')) <> ''
          OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug)
          OR EXISTS (SELECT 1 FROM takes tk WHERE tk.page_id = p.id) OR EXISTS (SELECT 1 FROM timeline_entries te WHERE te.page_id = p.id)
          OR EXISTS (SELECT 1 FROM tags t WHERE t.page_id = p.id AND t.tag_source IS DISTINCT FROM 'frontmatter')
          OR EXISTS (SELECT 1 FROM links l WHERE p.id IN (l.from_page_id, l.to_page_id) AND l.link_source = 'manual')) AS added,
        ARRAY(SELECT r.prefix FROM (SELECT prefix FROM access_rules WHERE source_id = $1 UNION ALL SELECT prefix FROM access_pending_coverage WHERE source_id = $1) r WHERE ${ruleCoversSql('p.slug', 'r.prefix')}) AS rules
        FROM pages p WHERE p.source_id = $1 AND p.type = 'email' AND p.frontmatter @> jsonb_build_object('thread_id', $2::text)) q
      ORDER BY CASE q.state WHEN 'live' THEN 0 WHEN 'hidden' THEN 1 ELSE 2 END, q.id DESC`,
    [sourceId, threadId, FACTS_FENCE_BEGIN, TAKES_FENCE_BEGIN]);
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

/** Frontmatter of a page whose address names a removed message: `closed` once a sync closed it, so one the owner opened again stays open; `open` while the brain has one user. */
const ADDRESS_MARK = 'address_names_removed_mail';

/**
 * A page that still shows part of a removed message: its subject in the `address`, or in the `text` a person changed, which
 * a sync keeps whole; `message` when that text holds the message itself, because the last render is not known. `readers`: the list it had, null when it had none. `owner`: who can still read it over MCP.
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
 * Closes a page that still shows part of a removed message, so only the brain's owner can read it. A brain with one user
 * (no owner set, no members, `access.serves` not `several`) has no other reader, so the page is named and stays open,
 * unless it holds the message itself.
 * With members and no owner set, the owner's own agent can't be told apart, and the page is closed to every reader over MCP.
 */
export async function closeForRemovedMail(engine: BrainEngine, sourceId: string, markdown: string, path: string, pages: readonly ThreadPage[], thread: GmailThreadData): Promise<{ markdown: string; found?: RemovedMailOnPage }> {
  const page = pages.find((p) => (p.source_path ?? `${p.slug}.md`) === path);
  const inAddress = addressNamesRemovedMail(path, thread);
  const own = page && showsRemovedMail(page, thread) ? await ownTextOf(engine, await wholePage(engine, page.slug, sourceId), parseMarkdown(markdown, path)) : { text: '', mixed: false };
  const inText = own.text !== '';
  if (!inAddress && !inText) return { markdown };
  const { owner } = await readersOwner(engine);
  const alone = !own.mixed && !owner && !await brainShared(engine) && (await brainServes(engine)).serves === 'one';
  const mark = page ? frontmatterOf(page)[ADDRESS_MARK] : undefined;
  const marked = inAddress ? withFrontmatterLine(markdown, ADDRESS_MARK, alone ? 'open' : 'closed') : markdown;
  if (!inText && (mark === 'closed' || (alone && mark === 'open'))) return { markdown: marked };
  const readers = page ? normalizeReaders(page.frontmatter) : null;
  const found = { source_id: sourceId, slug: path.slice(0, -'.md'.length), where: own.mixed ? 'message' as const : inText ? 'text' as const : 'address' as const, readers };
  if (alone || readers?.[0] === NOBODY) return { markdown: marked, found: { ...found, closed: !alone, owner: null } };
  const groups = owner ? await memberIdentity(engine, owner).then((m) => m.identity, () => []) : [];
  const ownerReads = owner !== null && (readers === null || readers.some((r) => r === `member:${owner}` || groups.includes(r)));
  return { markdown: withFrontmatterLine(marked, 'readable_by', JSON.stringify(ownerReads ? [`member:${owner}`] : [])), found: { ...found, closed: true, owner: ownerReads ? owner : null } };
}

/** `showsRemovedMail`, or an older page that does not record which messages it shows. */
export function mayShowRemovedMail(page: Pick<ThreadPage, 'frontmatter'>, thread: GmailThreadData): boolean {
  return showsRemovedMail(page, thread) || !Array.isArray(frontmatterOf(page).message_ids);
}

const frontmatterOf = (page: Pick<ThreadPage, 'frontmatter'>) =>
  (typeof page.frontmatter === 'string' ? JSON.parse(page.frontmatter) : page.frontmatter ?? {}) as Record<string, unknown>;

/** Whether the page still shows a message that has left the thread, or that sync no longer shows. */
export function showsRemovedMail(page: Pick<ThreadPage, 'frontmatter'>, thread: GmailThreadData): boolean {
  const fm = frontmatterOf(page);
  const present = new Set(thread.messages.filter((m) => !isExcludedGmailMessage(m.labelIds)).map((m) => m.id));
  if (hasExcludedGmailPageLabel(pageLabelIds(fm))) return true;
  if (Array.isArray(fm.message_ids)) return fm.message_ids.some((id) => !present.has(String(id)));
  return !present.has(String(fm.message_id)) || present.size < Number(fm.message_count ?? 0);
}
