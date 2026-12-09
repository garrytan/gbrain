/**
 * The one history reader of the belief ledger (docs/designs/BELIEF_LEDGER.md
 * section 8, privacy). Every read of events goes through `readBeliefHistory`;
 * remote callers never touch the table. A remote belief history read returns page and link events only (every fact, take,
 * ontology, hold, claim and coverage event is hidden, and so is every bulk summary and release), and the read fails closed. A remote
 * caller sees an event only when all hold:
 *   - the event is a page, link or link transition event, and its own visibility was `world` when recorded;
 *   - the stream page's current lifetime is visible now (a page made private later hides its earlier events; an ended lifetime
 *     hides them too), and the event was recorded under the slug the page holds now (a page renamed since hides the events recorded
 *     under its earlier slug, on every read, not only one that names slugs);
 *   - for links, every page-backed endpoint and the origin are visible now, and each slug the link's label carries is the one its page
 *     holds now;
 *   - the event is of a kind the allowlist table lists (engine-sql/belief-event-table.ts) and carries only fields it lists for the kind:
 *     any other event is hidden, and the pages its listed fields name (a rename's slugs and absorbed lifetime too) must be visible.
 * For every caller, a key with a `derived.hidden` (a purge hid the row it
 * describes, section 6.5) hides its events below that marker and its backfill
 * events at any id; the marker itself stays visible as the disclosure. Only
 * the source's current incarnation is read: a removed and re-added source
 * inherits no history.
 * A remote read asks the store for the rule in the read itself (`remote`): a row it hides takes no place under the
 * limit and moves no cursor, so a page of a hidden-only subject, key list or time window is the page of one that matches nothing, and
 * the paging below needs no row the caller may not read. A brain server answers a remote caller's raw `readBeliefHistoryRows` the
 * same way (served/remote-arg-scope.ts).
 */
import type { BrainEngine } from '../engine.ts';
import { aggregateFields, beliefEventShape } from '../engine-sql/belief-event-table.ts';
import { eventRefs, keyRefs } from '../engine-sql/belief-history-refs.ts';
import { valueHash } from './keys.ts';

const NON_PAGE_REOPEN_TYPES = [
  'fact.asserted', 'fact.revised', 'fact.adopted', 'fact.transferred',
  'take.asserted', 'take.revised', 'take.resolved', 'take.unresolved', 'take.transferred',
  'link.asserted', 'link.revised', 'link.transferred',
  'link.transition_added', 'link.transition_revised',
].map(t => `'${t}'`).join(', ');

/**
 * Excludes events hidden by a `derived.hidden` cutoff:
 * - for non-page subjects (`fact`, `take`, etc.), every event on the same key (pre-hide history,
 *   backfill, coverage-restart `baseline`, `reconcile`, or edits while `needs_rederive`) until a
 *   clean live/unmanaged assertion or revision lands on that key after the hide;
 * - for a page-level `derived.hidden` on `page_lifetime`, every event on that lifetime (pre-hide
 *   history, backfill, legacy post-hide `page.deleted`, coverage-restart `baseline`, `reconcile`,
 *   plain `restore_page`, or edits while `needs_rederive`) until a clean non-deleted publication
 *   (`page.published`, or `page.restored` from a non-`restore_page` rewrite) lands on that lifetime
 *   after the hide.
 */
export function derivedHiddenCutoffSql(alias: string, opts: { pageOnly?: boolean; allowMarker?: boolean } = {}): string {
  const pageBranch = `${alias}.page_lifetime IS NOT NULL AND h.subject_kind = 'page' AND h.page_lifetime = ${alias}.page_lifetime
    AND NOT (${alias}.id > h.id AND ${alias}.origin <> 'backfill' AND EXISTS (
      SELECT 1 FROM belief_events r
      WHERE r.source_id = h.source_id AND r.source_incarnation = h.source_incarnation
        AND r.subject_kind = 'page' AND r.page_lifetime = h.page_lifetime
        AND r.id > h.id AND r.id <= ${alias}.id
        AND r.origin IN ('live', 'unmanaged')
        AND (r.event_type = 'page.published' OR (r.event_type = 'page.restored' AND COALESCE(r.cause->>'op', '') <> 'restore_page'))
        AND COALESCE((r.value->>'deleted')::boolean, false) = false
        AND COALESCE((r.cause->>'needs_rederive')::boolean, false) = false))`;
  const subjectBranch = `${alias}.subject_kind <> 'page' AND h.subject_kind = ${alias}.subject_kind AND h.subject_key = ${alias}.subject_key
    AND NOT (${alias}.id > h.id AND ${alias}.origin <> 'backfill' AND EXISTS (
      SELECT 1 FROM belief_events r
      WHERE r.source_id = h.source_id AND r.source_incarnation = h.source_incarnation
        AND r.subject_kind = h.subject_kind AND r.subject_key = h.subject_key
        AND r.id > h.id AND r.id <= ${alias}.id
        AND r.origin IN ('live', 'unmanaged')
        AND r.event_type IN (${NON_PAGE_REOPEN_TYPES})
        AND COALESCE((r.cause->>'needs_rederive')::boolean, false) = false))`;
  const cleanSelf = `COALESCE((${alias}.cause->>'needs_rederive')::boolean, false) = false`;
  const body = opts.pageOnly ? pageBranch : `((${subjectBranch}) OR (${pageBranch}))`;
  const pred = `${cleanSelf} AND NOT EXISTS (SELECT 1 FROM belief_events h WHERE h.source_id = ${alias}.source_id AND h.source_incarnation = ${alias}.source_incarnation AND (h.event_type = 'derived.hidden' OR COALESCE((h.cause->>'needs_rederive')::boolean, false) = true) AND h.id <> ${alias}.id AND (${body}))`;
  return opts.allowMarker ? `(${alias}.event_type = 'derived.hidden' OR (${pred}))` : pred;
}

export interface BeliefHistoryRow {
  id: number; slug: string; page_lifetime: string | null; subject_kind: string; subject_key: string; event_type: string; origin: string;
  trust_tier: string; writer_tier: string | null; tier_basis: string; visibility: string; recorded_at: string; source_time: string | null;
  value: Record<string, unknown> | null; value_hash: string | null; prior_hash: string | null; state_hash: string; cause: Record<string, unknown>;
  purged: boolean; redacted_fields: string[] | null;
}

export interface BeliefHistoryQuery {
  sourceId: string; slug?: string; subjectKey?: string; remote: boolean; afterId?: number; limit?: number;
  /** Recorded-time window (after, until]. */
  recordedAfter?: string; recordedUntil?: string;
  /** Only these subject keys, below this event id (the history of keys before a window, read newest first with `descending`). */
  subjectKeys?: readonly string[]; beforeId?: number; descending?: boolean;
  /** The take holders a remote caller may read: no effect here, as a remote history read never returns a take event. */
  takesHolders?: readonly string[];
}

/**
 * Lifetimes a link key names (`L:<uuid>` references), for the endpoint visibility rule; null when the key is no link key by the grammar
 * of its writers (engine-sql/belief-history-refs.ts), whose row is then dropped (the stores hide such a row first; this is the second layer).
 */
function linkLifetimes(subjectKey: string): string[] | null {
  const refs = keyRefs(subjectKey);
  if (refs === null) return null;
  return refs.flatMap(ref => ('lifetime' in ref ? [ref.lifetime] : []));
}

export async function readBeliefHistory(engine: BrainEngine, q: BeliefHistoryQuery): Promise<BeliefHistoryRow[]> {
  return (await readBeliefHistoryPage(engine, q)).rows;
}

/**
 * One page of history and how far it read: `scanned` rows matched the query (a remote read counts the rows the caller may read), the last of them `lastScannedId`.
 * Page on these: a page is the last when it holds fewer than `limit` rows.
 */
export async function readBeliefHistoryPage(engine: BrainEngine, q: BeliefHistoryQuery): Promise<{ rows: BeliefHistoryRow[]; scanned: number; lastScannedId: number | null }> {
  const limit = Math.min(Math.max(q.limit ?? 1000, 1), 10_000);
  const raw = await engine.readBeliefHistoryRows({
    sourceId: q.sourceId, slug: q.slug ?? null, subjectKey: q.subjectKey ?? null, afterId: q.afterId ?? 0, limit,
    recordedAfter: q.recordedAfter ?? null, recordedUntil: q.recordedUntil ?? null, subjectKeys: q.subjectKeys ?? null, beforeId: q.beforeId ?? null,
    descending: q.descending === true, remote: q.remote,
  }) as unknown as Array<BeliefHistoryRow & { stream_visible: boolean | null }>;
  const json = (v: unknown) => typeof v === 'string' ? JSON.parse(v) : v;
  const out = raw.map(r => ({ ...r, id: Number(r.id), value: json(r.value) as BeliefHistoryRow['value'], cause: json(r.cause) as BeliefHistoryRow['cause'] }));
  const page = (kept: typeof out) => ({
    rows: kept.map(({ stream_visible: _, ...row }) => row),
    scanned: out.length, lastScannedId: out.at(-1)?.id ?? null,
  });
  if (!q.remote) return page(out);
  return page(await remoteVisibleBeliefRows(engine, out));
}

/** The raw history row fields the remote visibility rule reads (`readBeliefHistoryRows`). */
export interface RemoteBeliefRowFields {
  visibility: string; page_lifetime: string | null; stream_visible: boolean | null;
  subject_kind: string; subject_key: string; event_type: string; value?: unknown; cause: unknown;
}

/**
 * The rows of `rows` a remote caller may read (the rule in the header), in their order: the one filter of the remote
 * history reader here and of the brain server's answer to a remote `readBeliefHistoryRows` (served/remote-arg-scope.ts). A row is a page,
 * link or link transition event. A row keeps its own fields but nothing that commits to data the caller may
 * not read (`withoutHiddenCommitments`: the aggregate fields the table marks, such as a page event's totals, and hashes of them; the page state hash).
 */
export async function remoteVisibleBeliefRows<R extends RemoteBeliefRowFields>(engine: Pick<BrainEngine, 'listVisibleBeliefLifetimes'>, rows: readonly R[]): Promise<R[]> {
  const kinds: readonly string[] = ['page', 'link', 'link_transition'];
  const linkIds = [...new Set(rows.filter(r => r.subject_kind === 'link' || r.subject_kind === 'link_transition').flatMap(r => linkLifetimes(r.subject_key) ?? []))];
  const visibleLifetimes = new Set(linkIds.length ? await engine.listVisibleBeliefLifetimes(linkIds) : []);
  return rows.filter(r => r.visibility === 'world' && kinds.includes(r.subject_kind) && r.stream_visible === true
    && (r.subject_kind === 'page' || (linkLifetimes(r.subject_key)?.every(id => visibleLifetimes.has(id)) ?? false)))
    .flatMap(r => withoutHiddenCommitments(r) ?? []);
}

/**
 * A row as a remote caller reads it, without anything that commits to data the caller may not read. An event keeps its own fields but
 * not the ones the table of its kind marks as aggregates over other subjects (a page event's `counts`), and its value hash covers the value as sent, so no guess at the totals can be tested against it. Its prior hash
 * is the value hash of the previous event of the subject, which commits to the same totals, so a page event sends none. The page state
 * hash of any row is a hash over every subject of the page, private ones included, so no remote row sends it (the empty string). The
 * value arrives parsed, or as JSON text from a store that returns it so. Null when the row's kind or fields are not in the table.
 */
function withoutHiddenCommitments<R extends RemoteBeliefRowFields & { value?: unknown; value_hash?: unknown; prior_hash?: unknown; state_hash?: unknown }>(row: R): R | null {
  if (eventRefs(row) === null) return null;
  const bare = { ...row, state_hash: '' };
  const text = typeof row.value === 'string';
  let value: unknown;
  try { value = text ? JSON.parse(row.value as string) as unknown : row.value ?? null; } catch { return null; }
  const shape = beliefEventShape(row.subject_kind, row.event_type, value);
  if (shape === null) return null;
  const dropped = value !== null && typeof value === 'object' ? aggregateFields(shape).filter(field => field in (value as object)) : [];
  const pageEvent = row.subject_kind === 'page';
  if (!dropped.length) return pageEvent ? { ...bare, prior_hash: null } : bare;
  const rest = Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([field]) => !dropped.includes(field)));
  return { ...bare, value: text ? JSON.stringify(rest) : rest, value_hash: row.value_hash == null ? null : valueHash(rest), prior_hash: null };
}
