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
 *     holder); a take whose values were all purged has no holder and is hidden.
 * For every caller, a key with a `derived.hidden` (a purge hid the row it
 * describes, section 6.5) hides its events below that marker and its backfill
 * events at any id; the marker itself stays visible as the disclosure. Only
 * the source's current incarnation is read: a removed and re-added source
 * inherits no history.
 */
import type { BrainEngine } from '../engine.ts';
import { recordedLink } from '../closed-mark.ts';
import { callerIsOwner, closedReferenceFilterForCaller, remoteReadFloorSql } from '../search/private-visibility.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';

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
  /** Remote callers: the take holders they may read (the takes surfaces' allow-list); `['world']` when absent. */
  takesHolders?: readonly string[];
}

/** Lifetimes a link key names (`L:<uuid>` components), for the endpoint visibility rule. */
function linkLifetimes(subjectKey: string): string[] {
  const parts = JSON.parse(subjectKey) as unknown[];
  const flat = parts[0] === 'lt' ? (parts[1] as unknown[]) : parts;
  return flat.filter((p): p is string => typeof p === 'string' && p.startsWith('L:')).map(p => p.slice(2));
}

/** A link's key without its producer, which a date's key doesn't name. A link without an origin is its own page's, as its dates say. */
function linkIdentity(subjectKey: string): string {
  const parts = JSON.parse(subjectKey) as unknown[];
  const link = (parts[0] === 'lt' ? parts[1] : parts) as unknown[];
  return JSON.stringify([link[1], link[2], link[3], link[5] ?? link[1]]);
}

/**
 * The link events a caller doesn't get because only closed text states the link (closed-mark.ts): the event says so, or
 * the newest one of its subject does, as with a claim made private later. A date also goes with its links once all are closed.
 */
async function closedLinkEvents(engine: BrainEngine, sourceId: string, events: readonly BeliefHistoryRow[]): Promise<Set<number>> {
  const links = events.filter(e => e.subject_kind === 'link' || e.subject_kind === 'link_transition');
  if (!links.length) return new Set();
  const dates = links.filter(e => e.subject_kind === 'link_transition');
  const recorded = await engine.executeRaw<{ id: string | number; subject_kind: string; subject_key: string; open: boolean; newest: boolean }>(`SELECT e.id, e.subject_kind, e.subject_key, ${closedReferenceFilterForCaller(recordedLink('e'))} AS open,
      row_number() OVER (PARTITION BY e.subject_key ORDER BY e.id DESC) = 1 AS newest
    FROM belief_events e WHERE e.source_id = $1 AND e.subject_kind IN ('link', 'link_transition') AND (e.subject_key = ANY($2::text[])
      OR e.subject_key = ANY(ARRAY(SELECT k.subject_key FROM belief_events k WHERE k.source_id = $1 AND k.slug = ANY($3::text[]) AND k.subject_kind = 'link')))`,
    [sourceId, [...new Set(links.map(e => e.subject_key))], [...new Set(dates.map(e => e.slug))]]);
  const closed = recorded.filter(l => l.open !== true), ids = new Set(closed.map(l => Number(l.id))), keys = new Set(closed.filter(l => l.newest).map(l => l.subject_key));
  const linksNow = dates.length ? recorded.filter(l => l.newest && l.subject_kind === 'link') : [];
  const openNow = new Set(linksNow.filter(l => l.open === true).map(l => linkIdentity(l.subject_key)));
  const closedNow = new Set(linksNow.map(l => linkIdentity(l.subject_key)).filter(id => !openNow.has(id)));
  return new Set(links.filter(e => ids.has(e.id) || keys.has(e.subject_key) || (e.subject_kind === 'link_transition' && closedNow.has(linkIdentity(e.subject_key)))).map(e => e.id));
}

export async function readBeliefHistory(engine: BrainEngine, q: BeliefHistoryQuery): Promise<BeliefHistoryRow[]> {
  return (await readBeliefHistoryPage(engine, q)).rows;
}

/**
 * One page of history and how far it read: `scanned` rows matched the query before the remote filter, the last of them
 * `lastScannedId`. A remote page can hold fewer rows than `limit` and still not be the last; page on these, never on
 * `rows.length`.
 */
export async function readBeliefHistoryPage(engine: BrainEngine, q: BeliefHistoryQuery): Promise<{ rows: BeliefHistoryRow[]; scanned: number; lastScannedId: number | null }> {
  const rows = await engine.executeRaw<BeliefHistoryRow & { stream_visible: boolean | null; later_private: boolean; take_holder: string | null }>(`SELECT e.id, e.slug, e.page_lifetime::text AS page_lifetime,
      e.subject_kind, e.subject_key, e.event_type, e.origin, e.trust_tier, e.writer_tier, e.tier_basis, e.visibility, e.recorded_at, e.source_time,
      e.value, e.value_hash, e.prior_hash, e.state_hash, e.cause, e.purged, e.redacted_fields,
      (SELECT ${remoteReadFloorSql('p')} AND ${rederiveHiddenSql('pages', 'p')} AND (e.subject_kind NOT IN ('fact', 'take') OR ${quarantineFilterFragment('p')}) FROM belief_page_lifetimes l JOIN pages p ON p.source_id = l.source_id AND p.slug = l.slug
        AND p.deleted_at IS NULL AND (l.page_id IS NULL OR p.id = l.page_id)
        WHERE l.page_lifetime = e.page_lifetime AND l.ended_at IS NULL) AS stream_visible,
      (e.claim_fp IS NOT NULL AND EXISTS (SELECT 1 FROM belief_events v WHERE v.source_id = e.source_id AND v.source_incarnation = e.source_incarnation
        AND v.claim_fp = e.claim_fp AND v.subject_kind = e.subject_kind AND v.visibility = 'private' AND v.id > e.id)) AS later_private,
      CASE WHEN e.subject_kind = 'take' THEN COALESCE(e.value->>'holder', (SELECT t.value->>'holder' FROM belief_events t WHERE t.source_id = e.source_id
        AND t.source_incarnation = e.source_incarnation AND t.subject_kind = 'take' AND t.subject_key = e.subject_key AND t.id < e.id AND t.value->>'holder' IS NOT NULL
        ORDER BY t.id DESC LIMIT 1)) END AS take_holder
    FROM belief_events e
    WHERE e.source_id = $1 AND e.source_incarnation = (SELECT s.incarnation FROM sources s WHERE s.id = $1) AND ($2::text IS NULL OR e.slug = $2) AND ($3::text IS NULL OR e.subject_key = $3) AND e.id > $4
      AND ($6::timestamptz IS NULL OR e.recorded_at > $6::timestamptz) AND ($7::timestamptz IS NULL OR e.recorded_at <= $7::timestamptz)
      AND ($8::text[] IS NULL OR e.subject_key = ANY($8::text[])) AND ($9::bigint IS NULL OR e.id < $9::bigint)
      AND ${derivedHiddenCutoffSql('e', { allowMarker: true })}
      AND (e.event_type = 'derived.hidden' OR e.page_lifetime IS NULL OR NOT EXISTS (
        SELECT 1 FROM belief_page_lifetimes bpl JOIN pages p ON p.id = bpl.page_id
        WHERE bpl.page_lifetime = e.page_lifetime AND NOT ${rederiveHiddenSql('pages', 'p')}))
      AND (e.event_type = 'derived.hidden' OR e.subject_kind <> 'fact' OR NOT EXISTS (
        SELECT 1 FROM facts f
        WHERE f.source_id = e.source_id AND f.expired_at IS NULL
          AND (COALESCE(f.source_markdown_slug, f.entity_slug) = e.slug
            OR (e.page_lifetime IS NOT NULL AND EXISTS (
              SELECT 1 FROM belief_page_lifetimes bpl JOIN pages p ON p.id = bpl.page_id
              WHERE bpl.page_lifetime = e.page_lifetime AND COALESCE(f.source_markdown_slug, f.entity_slug) = p.slug)))
          AND (
            (f.dimension IS NULL AND e.subject_key::jsonb->>0 = 'f'
              AND f.visibility = e.visibility
              AND gbrain_fact_fingerprint(f.fact) = COALESCE(e.claim_fp, e.subject_key::jsonb->>3))
            OR (f.dimension IS NOT NULL AND e.subject_key::jsonb->>0 = 'o'
              AND e.subject_key::jsonb->>2 = f.dimension
              AND e.subject_key::jsonb->>3 = COALESCE(f.value_hash, '')
              AND f.visibility = e.visibility)
            OR (e.subject_key::jsonb->>0 = 'h'
              AND gbrain_fact_fingerprint(f.fact) = e.subject_key::jsonb->>3)
          )
          AND NOT ${rederiveHiddenSql('facts', 'f')}
          AND NOT (e.origin IN ('live', 'unmanaged') AND e.event_type = 'fact.asserted'
            AND COALESCE((e.cause->>'needs_rederive')::boolean, false) = false
            AND EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'facts' AND nr.derived_id = f.id::text AND e.recorded_at > nr.marked_at))))
      AND (e.event_type = 'derived.hidden' OR e.subject_kind <> 'take' OR NOT EXISTS (
        SELECT 1 FROM takes k JOIN pages p ON p.id = k.page_id
        WHERE p.source_id = e.source_id AND k.active = true
          AND (p.slug = e.slug OR (e.page_lifetime IS NOT NULL AND EXISTS (
            SELECT 1 FROM belief_page_lifetimes bpl WHERE bpl.page_lifetime = e.page_lifetime AND bpl.page_id = p.id)))
          AND (
            (e.subject_key::jsonb->>0 = 't'
              AND gbrain_fact_fingerprint(k.claim) = e.claim_fp
              AND k.holder = COALESCE(e.value->>'holder', (SELECT t.value->>'holder' FROM belief_events t
                WHERE t.source_id = e.source_id AND t.source_incarnation = e.source_incarnation
                  AND t.subject_kind = 'take' AND t.subject_key = e.subject_key AND t.id < e.id AND t.value->>'holder' IS NOT NULL
                ORDER BY t.id DESC LIMIT 1))
              AND k.kind = COALESCE(e.value->>'kind', (SELECT t.value->>'kind' FROM belief_events t
                WHERE t.source_id = e.source_id AND t.source_incarnation = e.source_incarnation
                  AND t.subject_kind = 'take' AND t.subject_key = e.subject_key AND t.id < e.id AND t.value->>'kind' IS NOT NULL
                ORDER BY t.id DESC LIMIT 1)))
            OR (e.subject_key::jsonb->>0 = 'h'
              AND gbrain_fact_fingerprint(k.claim) = e.subject_key::jsonb->>3)
          )
          AND NOT ${rederiveHiddenSql('takes', 'k')}
          AND NOT (e.origin IN ('live', 'unmanaged') AND e.event_type = 'take.asserted'
            AND COALESCE((e.cause->>'needs_rederive')::boolean, false) = false
            AND EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'takes' AND nr.derived_id = k.id::text AND e.recorded_at > nr.marked_at))))
    ORDER BY e.id ${q.descending ? 'DESC' : 'ASC'} LIMIT $5`, [q.sourceId, q.slug ?? null, q.subjectKey ?? null, q.afterId ?? 0, Math.min(Math.max(q.limit ?? 1000, 1), 10_000),
      q.recordedAfter ?? null, q.recordedUntil ?? null, q.subjectKeys ? [...q.subjectKeys] : null, q.beforeId ?? null]);
  const json = (v: unknown) => typeof v === 'string' ? JSON.parse(v) : v;
  const out = rows.map(r => ({ ...r, id: Number(r.id), value: json(r.value) as BeliefHistoryRow['value'], cause: json(r.cause) as BeliefHistoryRow['cause'] }));
  const page = (kept: typeof out) => ({ rows: kept.map(({ stream_visible: _, later_private: __, take_holder: ___, ...row }) => row), scanned: out.length, lastScannedId: out.at(-1)?.id ?? null });
  if (!q.remote) return page(out);
  const linkIds = [...new Set(out.filter(r => r.subject_kind === 'link' || r.subject_kind === 'link_transition').flatMap(r => linkLifetimes(r.subject_key)))];
  const visibleLifetimes = new Set(linkIds.length ? (await engine.executeRaw<{ page_lifetime: string }>(`SELECT l.page_lifetime::text AS page_lifetime
    FROM belief_page_lifetimes l JOIN pages p ON p.source_id = l.source_id AND p.slug = l.slug AND p.deleted_at IS NULL AND (l.page_id IS NULL OR p.id = l.page_id)
    WHERE l.page_lifetime = ANY($1::uuid[]) AND l.ended_at IS NULL AND ${remoteReadFloorSql('p')} AND ${rederiveHiddenSql('pages', 'p')}`, [linkIds])).map(r => r.page_lifetime) : []);
  const closedLinks = callerIsOwner() ? new Set<number>() : await closedLinkEvents(engine, q.sourceId, out);
  const holders = new Set(q.takesHolders ?? ['world']);
  return page(out.filter(r => r.visibility === 'world' && r.later_private !== true
    && (r.subject_kind !== 'take' || typeof r.take_holder === 'string' && holders.has(r.take_holder))
    && (r.page_lifetime == null ? r.subject_kind === 'fact' : r.stream_visible === true)
    && (r.subject_kind !== 'link' && r.subject_kind !== 'link_transition' || linkLifetimes(r.subject_key).every(id => visibleLifetimes.has(id)) && !closedLinks.has(r.id))));
}
