/**
 * `coverage` on entity cards, entity misses and get_backlinks: whether every
 * page in the caller's permitted sources has been scanned for recognized
 * names. Read from the per-source status row the mention pass maintains plus
 * the due pages written since its last count (an indexed read over recent
 * pages per source), never a whole-brain scan, and never another source's
 * state. A row counted by a binary with other extractor versions (its
 * version stamp differs) is recounted once and the count saved on the row,
 * so a version bump shows every version-behind page as pending, whatever its
 * `updated_at`, until the sweep reaches it.
 *
 * States: `complete`; `pending` (pages written or invalidated since the last
 * pass, pages behind the binary's mention or alias version, or no pass yet);
 * `disabled` (auto_link or mentions.auto_link is off);
 * `type_not_linkable` (cards only: nothing links to this page type by
 * mention); `failed` (the last pass could not build the index). Any state but
 * `complete` carries `degraded: true` and a `[gbrain notice mention_index]`.
 */

import { lacksRawSql } from '../engine-capabilities.ts';
import type { BrainEngine } from '../engine.ts';
import type { Action, Notice } from '../agent-output.ts';
import { linkableTypesFor, loadSourcePack, readMentionPolicy } from './policy.ts';
import { INDEX_VERSION_STAMP, MENTION_EXTRACTOR_VERSION, ALIAS_DERIVATION_VERSION, countIndexDuePages, splitStoredFingerprint } from './pass.ts';

export type CoverageState = 'complete' | 'pending' | 'disabled' | 'type_not_linkable' | 'failed';

export interface MentionCoverage {
  state: CoverageState;
  pending_pages: number;
  last_pass_at: string | null;
  degraded?: true;
  pending_sources?: string[];
}

const toIso = (v: unknown): string | null => {
  if (v == null) return null;
  const ms = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

/** `2026-08-10T12:00:00.000123Z`: a stored time with its microseconds, as the status read projects counted_at. */
const MICRO_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const COUNTED_AT_MICROS = `to_char(counted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * The "written since the count" bound: counted_at at the microsecond it was stored. A bound cut to the
 * millisecond (a Date) moves before the count, so a page written earlier in that millisecond, already
 * in the saved count, is counted again.
 */
const countedSince = (v: unknown): string | null => (typeof v === 'string' && MICRO_ISO.test(v) ? v : toIso(v));

/** Coverage over `sourceIds` (the caller's permitted sources). */
export async function readMentionCoverage(engine: Pick<BrainEngine, 'executeRaw' | 'getConfig'> & Partial<Pick<BrainEngine, 'readMentionIndexStatus' | 'recountMentionIndexStatus' | 'countMentionDueSince' | 'countSourcePages' | 'countIndexDuePagesTyped'>>, sourceIds: string[]): Promise<MentionCoverage> {
  const policy = await readMentionPolicy(engine);
  const rows = lacksRawSql(engine as BrainEngine) ? await engine.readMentionIndexStatus!(sourceIds) : await engine.executeRaw<{ source_id: string; state: string; pending: number; counted_at: unknown; last_pass_at: unknown; policy_fingerprint: string | null }>(
    `SELECT source_id, state, pending, ${COUNTED_AT_MICROS} AS counted_at, last_pass_at, policy_fingerprint FROM mention_index_status WHERE source_id = ANY($1::text[])`, [sourceIds]);
  const bySource = new Map(rows.map(r => [r.source_id, r]));
  let pending = 0;
  const degradedSources: string[] = [];
  let failed = false;
  let unsettled = false;
  let last: string | null = null;
  for (const sourceId of sourceIds) {
    const row = bySource.get(sourceId);
    const lastPass = toIso(row?.last_pass_at);
    if (lastPass && (!last || lastPass > last)) last = lastPass;
    if (!policy.enabled) continue;
    if (!row || row.state === 'disabled') {
      const [n] = lacksRawSql(engine as BrainEngine) ? [{ n: await engine.countSourcePages!(sourceId) }] : await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL', [sourceId]);
      const sourcePending = Number(n?.n ?? 0);
      pending += sourcePending;
      if (sourcePending > 0) degradedSources.push(sourceId);
      continue;
    }
    if (row.state === 'failed') failed = true;
    // A pass that had no time to save a changed name list leaves the row pending with no page counted due yet.
    if (row.state === 'pending') unsettled = true;
    const rowDegraded = row.state === 'failed' || row.state === 'pending';
    const stored = splitStoredFingerprint(row.policy_fingerprint);
    if (stored.versions !== INDEX_VERSION_STAMP) {
      // Counted by another binary: recount once (pages behind this binary's versions are due whatever their updated_at) and save it.
      const types = linkableTypesFor(await loadSourcePack(engine, sourceId), policy);
      const due = lacksRawSql(engine as BrainEngine) ? await engine.countIndexDuePagesTyped!(sourceId, types, MENTION_EXTRACTOR_VERSION, ALIAS_DERIVATION_VERSION) : await countIndexDuePages(engine, sourceId, types);
      if (lacksRawSql(engine as BrainEngine)) await engine.recountMentionIndexStatus!({ sourceId, pending: due, fingerprint: `${stored.hash ?? ''};${INDEX_VERSION_STAMP}`, expectedFingerprint: row.policy_fingerprint }).catch(() => undefined);
      else await engine.executeRaw(
        `UPDATE mention_index_status SET pending = $2, counted_at = now(), policy_fingerprint = $3, updated_at = now(),
                state = CASE WHEN state = 'complete' AND $2::int > 0 THEN 'pending' ELSE state END
          WHERE source_id = $1 AND policy_fingerprint IS NOT DISTINCT FROM $4`,
        [sourceId, due, `${stored.hash ?? ''};${INDEX_VERSION_STAMP}`, row.policy_fingerprint]).catch(() => undefined);
      pending += due;
      if (due > 0 || rowDegraded) degradedSources.push(sourceId);
      continue;
    }
    // Pages written at or after the last count that are not scanned at their current content (the index on updated_at keeps it small).
    const [since] = lacksRawSql(engine as BrainEngine) ? [{ n: await engine.countMentionDueSince!(sourceId, countedSince(row.counted_at) ?? '-infinity', MENTION_EXTRACTOR_VERSION) }] : await engine.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
        WHERE p.source_id = $1 AND p.updated_at >= $2::text::timestamptz AND p.deleted_at IS NULL
          AND (s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM $3)`,
      [sourceId, countedSince(row.counted_at) ?? '-infinity', MENTION_EXTRACTOR_VERSION]);
    const sourcePending = Number(row.pending ?? 0) + Number(since?.n ?? 0);
    pending += sourcePending;
    if (sourcePending > 0 || rowDegraded) degradedSources.push(sourceId);
  }
  const state: CoverageState = !policy.enabled ? 'disabled' : failed ? 'failed' : pending > 0 || unsettled ? 'pending' : 'complete';
  const pendingSources = policy.enabled && degradedSources.length > 0 ? [...new Set(degradedSources)] : undefined;
  return {
    state,
    pending_pages: policy.enabled ? pending : 0,
    last_pass_at: last,
    ...(state === 'complete' ? {} : { degraded: true as const }),
    ...(pendingSources ? { pending_sources: pendingSources } : {}),
  };
}

const WHY: Record<Exclude<CoverageState, 'complete'>, (c: MentionCoverage) => string> = {
  pending: c => (c.pending_pages > 0
    ? `${c.pending_pages} page(s) have not been scanned for entity names yet, so references from them are missing; `
    : 'The entity name list changed and pages have not been checked against it yet, so references may be missing; ') +
    'a short or empty list is not proof that nothing else mentions this entity.',
  disabled: () => 'Mention linking is off (auto_link or mentions.auto_link is false), so only explicit links are listed, not pages that name this entity.',
  type_not_linkable: () => 'This page type is not a linkable entity type, so pages that only name it are not listed; explicit links are. ' +
    'Add the type with `gbrain config set mentions.entity_types +<type>` to link it.',
  failed: () => 'The last mention pass could not build the name index, so references may be missing or stale.',
};

/**
 * The model-visible notice for a degraded coverage; null when complete.
 * Pending and failed indexes name the free catch-up sweep; a policy state
 * (disabled, type not linkable) names the setting the user controls.
 */
export function mentionCoverageNotice(coverage: MentionCoverage, entityType?: string | null): Notice | null {
  if (coverage.state === 'complete') return null;
  const why = WHY[coverage.state](coverage);
  if (coverage.state === 'disabled') {
    return { code: 'mention_index', kind: 'degraded', why, fix: { argv: ['gbrain', 'config', 'set', 'mentions.auto_link', 'true'], consent: [],
      actor: 'user', requires_exclusive: false, why: 'Turns mention linking back on; the next `gbrain extract --stale` links every page.',
      verify: { argv: ['gbrain', 'config', 'get', 'mentions.auto_link'] } } };
  }
  if (coverage.state === 'type_not_linkable') {
    return { code: 'mention_index', kind: 'degraded', why, fix: { argv: ['gbrain', 'config', 'set', 'mentions.entity_types', `+${entityType ?? '<type>'}`],
      consent: [], actor: 'user', requires_exclusive: false, why: 'Makes this page type linkable; the next `gbrain extract --stale` links pages that name it.',
      verify: { argv: ['gbrain', 'config', 'get', 'mentions.entity_types'] } } };
  }
  const MAX_CHAINED_SOURCES = 8;
  const sources = [...new Set((coverage.pending_sources ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const catchUp = (id?: string): string[] => ['gbrain', 'extract', '--stale', '--catch-up', ...(id ? ['--source-id', id] : [])];
  const fixBase = {
    consent: [] as Action['consent'],
    actor: 'agent' as const,
    requires_exclusive: false,
    why: 'Scans the pending pages for entity names and links them; free (no model calls). Then call entity again.',
  };
  const overflow = Math.max(0, sources.length - MAX_CHAINED_SOURCES);
  const scopedWhy = overflow > 0
    ? `${why} Showing the first ${MAX_CHAINED_SOURCES} pending sources (${overflow} more pending source${overflow === 1 ? '' : 's'} remain; rerun after catching up these ${MAX_CHAINED_SOURCES}).`
    : why;
  const argvs: string[][] = sources.length === 0
    ? [catchUp()]
    : sources.slice(0, MAX_CHAINED_SOURCES).map(id => catchUp(id));
  const chained = argvs.length > 1;
  const chain = (steps: string[][]): Pick<Action, 'argv' | 'chain_then' | 'then'> => ({
    argv: steps[0],
    ...(chained ? { chain_then: true as const } : {}),
    ...(steps.length > 1 ? { then: { ...fixBase, ...chain(steps.slice(1)) } } : {}),
  });
  return {
    code: 'mention_index',
    kind: 'degraded',
    why: scopedWhy,
    fix: {
      ...fixBase,
      ...chain(argvs),
      verify: { argv: ['gbrain', 'doctor', '--only', 'links_extraction_lag', '--json'] },
    },
  };
}
