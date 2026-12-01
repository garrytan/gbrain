/**
 * The one history reader of the belief ledger (docs/designs/BELIEF_LEDGER.md
 * section 8, privacy). Every read of events goes through `readBeliefHistory`;
 * remote callers never touch the table. A remote caller sees an event only when
 * all hold, and the read fails closed when an owner cannot be resolved:
 *   - the event's own visibility was `world` when recorded, and no later
 *     event of the same claim (any key, so a fact moved to `private`) is
 *     private: making a claim private hides its earlier world history;
 *   - the stream page's current lifetime is visible now (a page made private
 *     later hides its earlier events; an ended lifetime hides them too), and
 *     for facts and takes it is not quarantined (#6259: a quarantined page's
 *     claims are scraped text, kept from remote readers as its body is);
 *   - for links, every page-backed endpoint and the origin are visible now;
 *   - for takes, the take's holder is one the caller may read (`takesHolders`, default `['world']`, the takes
 *     surfaces' rule). A removal carries no value, so its holder is the key's newest earlier value's (one key is one
 *     holder); a take whose values were all purged has no holder and is hidden;
 *   - the event is of a kind the allowlist table lists (engine-sql/belief-event-table.ts) and carries only fields it lists for the kind:
 *     any other event is hidden, and the pages its listed fields name (a rename's slugs and absorbed lifetime too) must be visible.
 * For every caller, a key with a `derived.hidden` (a purge hid the row it
 * describes, section 6.5) hides its events below that marker and its backfill
 * events at any id; the marker itself stays visible as the disclosure. Only
 * the source's current incarnation is read: a removed and re-added source
 * inherits no history.
 * A remote read asks the store for the rule in the read itself (`remote`, `takesHolders`): a row it hides takes no place under the
 * limit and moves no cursor, so a page of a hidden-only subject, key list or time window is the page of one that matches nothing, and
 * the paging below needs no row the caller may not read. A brain server answers a remote caller's raw `readBeliefHistoryRows` the
 * same way, with take holder `world` (served/remote-arg-scope.ts).
 */
import type { BrainEngine } from '../engine.ts';
import { aggregateFields, beliefEventShape } from '../engine-sql/belief-event-table.ts';
import { eventRefs, keyRefs } from '../engine-sql/belief-history-refs.ts';
import { valueHash } from './keys.ts';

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
  /** Remote callers: the take holders they may read (the takes surfaces' allow-list); `['world']` when absent. */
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
    descending: q.descending === true, remote: q.remote, takesHolders: q.remote ? q.takesHolders ?? ['world'] : undefined,
  }) as unknown as Array<BeliefHistoryRow & { stream_visible: boolean | null; later_private: boolean; take_holder: string | null }>;
  const json = (v: unknown) => typeof v === 'string' ? JSON.parse(v) : v;
  const out = raw.map(r => ({ ...r, id: Number(r.id), value: json(r.value) as BeliefHistoryRow['value'], cause: json(r.cause) as BeliefHistoryRow['cause'] }));
  const page = (kept: typeof out) => ({
    rows: kept.map(({ stream_visible: _, later_private: __, take_holder: ___, ...row }) => row),
    scanned: out.length, lastScannedId: out.at(-1)?.id ?? null,
  });
  if (!q.remote) return page(out);
  return page(await remoteVisibleBeliefRows(engine, out, q.takesHolders ?? ['world']));
}

/** The raw history row fields the remote visibility rule reads (`readBeliefHistoryRows`). */
export interface RemoteBeliefRowFields {
  visibility: string; later_private: boolean; take_holder: string | null; page_lifetime: string | null; stream_visible: boolean | null;
  subject_kind: string; subject_key: string; event_type: string; value?: unknown; cause: unknown;
}

/**
 * The rows of `rows` a remote caller may read (the rule in the header), in their order: the one filter of the remote
 * history reader here and of the brain server's answer to a remote `readBeliefHistoryRows` (served/remote-arg-scope.ts).
 * `holders` are the take holders the caller may read. A row keeps its own fields but nothing that commits to data the caller may
 * not read (`withoutHiddenCommitments`: the aggregate fields the table marks, such as a page event's totals or a bulk retier's counts over
 * the stream, and hashes of them; the page state hash).
 */
export async function remoteVisibleBeliefRows<R extends RemoteBeliefRowFields>(engine: Pick<BrainEngine, 'listVisibleBeliefLifetimes'>, rows: readonly R[], holders: readonly string[]): Promise<R[]> {
  const linkIds = [...new Set(rows.filter(r => r.subject_kind === 'link' || r.subject_kind === 'link_transition').flatMap(r => linkLifetimes(r.subject_key) ?? []))];
  const visibleLifetimes = new Set(linkIds.length ? await engine.listVisibleBeliefLifetimes(linkIds) : []);
  const readable = new Set(holders);
  return rows.filter(r => r.visibility === 'world' && r.later_private !== true
    && (r.subject_kind !== 'take' || typeof r.take_holder === 'string' && readable.has(r.take_holder))
    && (r.page_lifetime == null ? r.subject_kind === 'fact' : r.stream_visible === true)
    && (r.subject_kind !== 'link' && r.subject_kind !== 'link_transition' || (linkLifetimes(r.subject_key)?.every(id => visibleLifetimes.has(id)) ?? false)))
    .flatMap(r => withoutHiddenCommitments(r) ?? []);
}

/**
 * A row as a remote caller reads it, without anything that commits to data the caller may not read. An event keeps its own fields but
 * not the ones the table of its kind marks as aggregates over other subjects (a page event's `counts`, a bulk retier summary's
 * `subjects` and `to`), and its value hash covers the value as sent, so no guess at the totals can be tested against it. Its prior hash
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
