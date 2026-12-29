/**
 * The owner review queue and `trust explain` (#5575: CEO-2, DX-7, DX-10,
 * DX-14, DX-16, ENG-22; #12820; #11935). One read-only view over existing
 * state, with the complete command for every decision:
 *
 * - pending trust proposals of every action (`tp<id>`): guarded
 *   supersessions, guarded forgets, and pages an agent edit lowered (CEO-12);
 * - unconfirmed standing preferences: facts of kind preference/commitment at
 *   agent_written or lower that the write gate flagged `standing_instruction`;
 * - write-gate holds (`h<id>`);
 * - contradictions (`dp<id>`): pending decide_proposals whose two facts are
 *   both still active, from the keyless claim lane (facts/claim-conflicts.ts)
 *   and the paid conflict sweep alike;
 * - agent-written pages the write gate flagged as instructions (#7116),
 *   accurately reflecting effective `trust.agent_activation` (allow vs suppress,
 *   matching `loadTrustReadConfig`) and grouping imported transcript warnings
 *   by default with opt-in expansion (`--expand-transcripts` / `--all`);
 * - the owner's active allow rules (`a<id>`) and the kill-switch state.
 *
 * All queries report exact total counts without silent LIMIT 1000 truncation,
 * support pagination (`limit`/`offset`/`all`), and mark `truncated: true`
 * whenever results are capped.
 */
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { currentHoldStore, readKillSwitchReceipt, trustKillSwitchState } from './owner-actions.ts';
import { getTrustProposal, pendingTrustProposalsFor, SHARE_HELD_GUARD, trustProposalRef, type TrustProposalAction, type TrustProposalRow } from './proposals.ts';
import { normalizeTrustProposal } from '../engine-sql/trust-proposals.ts';
import { lowerPageState, readPageTrustState } from './page-handlers.ts';
import { heldLabelsText } from './page-write.ts';
import { isWaitingLine, waitingLineName, waitingLineSql } from './deleted-lines.ts';
import { TRUST_MARKER_REPAIR_COMMAND } from './marker-repair.ts';
import { formatTrustRef, pageRef, parseTrustRef, resolvePageRef } from './refs.ts';
import { compareTrust, OWNER_TIER_FLOOR, storedTrustTier, trustLabel, USER_SAID_ORIGIN_MARKER, type TrustTier } from './tier.ts';
import { isUserSaid, trustFields, trustLabelWords } from '../eligibility/labels.ts';
import { loadAgentActivationMode, type AgentActivationMode } from '../eligibility/policy.ts';
import { ACTIVATION_REASON_FAMILIES, ACTIVATION_TIER_CEILING, activationSuppressedSql, projectionEligibleSql } from '../eligibility/sql.ts';
import { claimPendingSql, TRUST_CLAIM_RESUME_COMMAND } from './claim-state.ts';
import { listTrustAllowRules, type TrustAllowRule } from './allow-rules.ts';
import { isQuarantined, QUARANTINE_FILTER_FRAGMENT } from '../quarantine.ts';
import {
  factAckRevisionSql, hasReceiptAckColumns, isTranscriptPageSql, pageAckRevision, pageAckRevisionSql, transcriptProviderSql, unacknowledgedFlagReceiptSql,
} from './acknowledgments.ts';

export const TRUST_REVIEW_KINDS = ['proposal', 'lowered_page', 'preference', 'hold', 'contradiction', 'flagged_page'] as const;
export type TrustReviewKind = typeof TRUST_REVIEW_KINDS[number];

/** Default page size when neither `limit` nor `all` is passed. Accurate totals and `truncated` are always returned. */
export const DEFAULT_TRUST_REVIEW_LIMIT = 1000;

export interface TrustReviewItem {
  ref: string;
  kind: TrustReviewKind;
  /** The proposal action, `preference`/`commitment`, or the held row kind. */
  detail: string;
  source_id: string;
  /** `p:<source>/<slug>` of the page the item belongs to, or null. */
  page: string | null;
  /** UTC day the item was created or last seen (YYYY-MM-DD). */
  day: string;
  created_at: string;
  tier: TrustTier;
  label: string;
  summary: string;
  /** Complete argv per decision (DX-7). Tier-raising ones are the user's to run on a TTY (DX-3). */
  commands: Partial<Record<TrustReviewCommand, string[]>>;
  /** Contradiction items: who runs each command, the consent it needs, whether it can be undone and how. */
  command_meta?: Partial<Record<TrustReviewCommand, TrustReviewCommandMeta>>;
  /** A proposal whose target page the write gate flagged as an instruction: accepting it confirms that page, so accept-all skips it. */
  flagged?: true;
  /** A line the owner deleted in the note's file, which a sync kept (trust/deleted-lines.ts). */
  deleted_in_file?: true;
  /** Present on imported transcript flagged_page rows when expanded. */
  transcript_provider?: string;
}

export type TrustReviewCommand = 'confirm' | 'acknowledge' | 'drop' | 'release' | 'revert' | 'repair' | 'explain' | 'supersede' | 'forget';
export interface TrustReviewCommandMeta { actor: 'agent' | 'user'; consent: 'ask_user' | 'owner_tty'; durable: boolean; undo?: string[]; why: string }

export interface TrustReviewTranscriptGroup {
  source_id: string;
  provider: string;
  count: number;
  oldest_day: string;
  newest_day: string;
  sample_refs: string[];
  expanded: boolean;
  activation: AgentActivationMode;
  inspect_command: string[];
}

export interface TrustReviewKindCount {
  total: number;
  returned: number;
  truncated: boolean;
}

export interface TrustReviewFilter {
  /** `--from <source>` */
  sourceId?: string;
  /** `--kind`: a review kind or a proposal action. */
  kind?: string;
  /** `--since` */
  since?: Date;
  /** `--waiting <slug>`: only the lines the owner deleted in that note's file, which a sync kept. */
  waiting?: string;
  /** `--expand-transcripts`: list individual flagged imported transcript pages instead of grouping them. */
  expandTranscripts?: boolean;
  /** `--all`: expand transcripts and return every matching item without capping at DEFAULT_TRUST_REVIEW_LIMIT. */
  all?: boolean;
  /** `--limit <N>`: explicit page size for actionable items (positive integer). */
  limit?: number;
  /** `--offset <N>`: pagination offset into the sorted actionable item list (non-negative integer). */
  offset?: number;
  /** `--include-acknowledged`: include flagged pages and standing preferences the owner already acknowledged at their current revision. */
  includeAcknowledged?: boolean;
}

export interface TrustReview {
  schema_version: 1;
  items: TrustReviewItem[];
  groups: Array<{ day: string; page: string | null; refs: string[] }>;
  transcript_groups: TrustReviewTranscriptGroup[];
  allow_rules: Array<TrustAllowRule & { remove: string[] }>;
  kill_switch: { state: 'disabled' | 'enabled' | null; at: string | null; undo: string[] | null };
  counts: Record<TrustReviewKind, number>;
  activation_policy: AgentActivationMode;
  truncated: boolean;
  totals: { total: number; actionable: number; grouped_transcripts: number; returned: number };
  pagination: {
    limit: number | null;
    offset: number;
    has_more: boolean;
    truncated: boolean;
    by_kind: Record<TrustReviewKind, TrustReviewKindCount>;
  };
}

const PROPOSAL_ACTIONS: readonly string[] = ['supersede_fact', 'supersede_take', 'forget', 'lower_page', 'confirm'];
const day = (iso: string): string => iso.slice(0, 10);
const snippet = (text: unknown, max = 80): string => {
  const flat = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
};
const trust = (...args: string[]): string[] => ['gbrain', 'trust', ...args];
const rowRef = (table: string | null, id: number | null): string => id === null ? ''
  : `${table === 'facts' ? 'f' : table === 'takes' ? 't' : table === 'pages' ? 'page ' : table === 'timeline_entries' ? 'timeline row ' : ''}${id}`;
/** W1 #6783 §12 (a): what a held lower-tier write would have done (trust/fence-guard.ts). */
const HELD_VERBS: Record<string, string> = { removed: 'remove', replaced: 'replace', deactivated: 'deactivate', detail_changed: 'rewrite' };

function activationSummaryPhrase(mode: AgentActivationMode): string {
  return mode === 'allow'
    ? 'used proactively, labeled unconfirmed'
    : 'not used proactively until you confirm it';
}

export function parseTrustReviewKind(value: string): string {
  if ((TRUST_REVIEW_KINDS as readonly string[]).includes(value) || PROPOSAL_ACTIONS.includes(value)) return value;
  throw opError('invalid_params', `--kind must be one of ${[...TRUST_REVIEW_KINDS, ...PROPOSAL_ACTIONS].join(', ')}.`,
    `Pass --kind with one of: ${[...TRUST_REVIEW_KINDS, ...PROPOSAL_ACTIONS].join(', ')}.`);
}

/** `--since` as an ISO date/time or a relative duration (`7d`, `12h`). */
export function parseTrustSince(value: string, now = Date.now()): Date {
  const rel = /^(\d{1,4})([dh])$/.exec(value);
  if (rel) return new Date(now - Number(rel[1]) * (rel[2] === 'd' ? 86_400_000 : 3_600_000));
  const at = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(value) || Number.isNaN(at.getTime())) {
    throw opError('invalid_params', `--since must be a date (2026-10-01) or a duration (7d, 12h); got ${JSON.stringify(value)}.`, 'Pass --since 7d or --since 2026-10-01.');
  }
  return at;
}

const wants = (filter: TrustReviewFilter, kind: TrustReviewKind, action?: string): boolean =>
  !filter.kind || filter.kind === kind || (action !== undefined && filter.kind === action);

async function pageOf(engine: BrainEngine, p: TrustProposalRow): Promise<string | null> {
  if (p.target_table === 'pages') {
    const slug = typeof p.before_state.slug === 'string' ? p.before_state.slug
      : (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE id = $1', [p.target_id]))[0]?.slug;
    return slug ? pageRef(p.source_id, slug) : null;
  }
  if (p.target_table === 'facts') {
    const [f] = await engine.executeRaw<{ slug: string | null }>('SELECT source_markdown_slug AS slug FROM facts WHERE id = $1', [p.target_id]);
    return f?.slug ? pageRef(p.source_id, f.slug) : null;
  }
  if (p.target_table === 'takes' || p.target_table === 'timeline_entries') {
    const [t] = await engine.executeRaw<{ slug: string }>(`SELECT p.slug FROM ${p.target_table} t JOIN pages p ON p.id = t.page_id WHERE t.id = $1`, [p.target_id]);
    return t ? pageRef(p.source_id, t.slug) : null;
  }
  return null;
}

/** #6550: an agent edit lowered the page to unknown only because its frontmatter still carries an `unknown` marker. */
function isLoweredByUnknownMarker(p: TrustProposalRow, marker: string | null): boolean {
  const s = lowerPageState(p);
  return s.edited_tier === 'unknown' && s.prior_tier !== 'unknown' && marker === 'unknown';
}

function proposalItem(p: TrustProposalRow, page: string | null, markerRepair = false, line?: unknown): TrustReviewItem {
  const ref = trustProposalRef(p.id);
  if (p.action === 'lower_page') {
    const s = lowerPageState(p);
    return {
      ref, kind: 'lowered_page', detail: p.action, source_id: p.source_id, page, day: day(p.updated_at), created_at: p.created_at,
      tier: s.edited_tier, label: trustLabel(s.edited_tier),
      summary: `An agent edit lowered ${page ?? `page ${p.target_id}`} from "${trustLabel(s.prior_tier)}" to "${trustLabel(s.edited_tier)}"`
        + (s.labels ? `; it asked to widen privacy labels (${heldLabelsText(s.labels)}), which stay as they were until you confirm` : ''),
      commands: { confirm: trust('confirm', ref), ...(s.version_id !== null ? { revert: trust('revert', ref) } : {}), drop: trust('drop', ref),
        ...(markerRepair ? { repair: [...TRUST_MARKER_REPAIR_COMMAND] } : {}), explain: trust('explain', ref) },
    };
  }
  const tier = storedTrustTier(p.after_state.tier ?? p.before_state.related_tier ?? p.before_state.new_tier);
  const target = rowRef(p.target_table, p.target_id);
  const related = rowRef(p.related_table, p.related_id);
  const held = p.action === 'forget' ? HELD_VERBS[String(p.before_state.change)] : undefined;
  const waits = isWaitingLine(p);
  const what = waits ? `You no longer have the ${waitingLineName(p)} ${JSON.stringify(snippet(line, 160))} in the note's file; it stays saved until you decide`
    : held ? `A lower-trust write would ${held} ${target}` : p.action === 'forget' ? `An agent asked to forget ${target}`
    : p.before_state.guard === SHARE_HELD_GUARD ? `A member shared ${target} about member ${String(p.before_state.member)}; it stays private until you confirm it`
    : `${related || 'A lower-trust write'} would ${p.action === 'confirm' ? 'confirm' : 'supersede'} ${target}`;
  return {
    ref, kind: 'proposal', detail: p.action, source_id: p.source_id, page, day: day(p.created_at), created_at: p.created_at,
    tier, label: trustLabel(tier), summary: `${what} (${p.proposer})`,
    commands: { confirm: trust('confirm', ref), drop: trust('drop', ref), explain: trust('explain', ref) }, ...(waits ? { deleted_in_file: true as const } : {}),
  };
}

async function pendingProposals(
  engine: BrainEngine,
  filter: TrustReviewFilter,
  hasGateTable: boolean,
  fetchCap: number | null,
): Promise<{ items: TrustReviewItem[]; proposalTotal: number; loweredPageTotal: number }> {
  const action = filter.kind && PROPOSAL_ACTIONS.includes(filter.kind) ? filter.kind as TrustProposalAction
    : filter.kind === 'lowered_page' ? 'lower_page' : undefined;
  const excludeLower = filter.kind === 'proposal';
  const where = `tp.status = 'pending' AND ($1::text IS NULL OR tp.source_id = $1) AND ($2::text IS NULL OR tp.action = $2)
    AND ($3::timestamptz IS NULL OR tp.created_at >= $3)${excludeLower ? ` AND tp.action <> 'lower_page'` : ''}
    AND ($4::text IS NULL OR (tp.action = 'forget' AND tp.before_state->>'from_file' = 'true' AND ${waitingLineSql('tp').slug} = $4))`;
  const params: unknown[] = [filter.sourceId ?? null, action ?? null, filter.since?.toISOString() ?? null, filter.waiting ?? null];
  const countRows = await engine.executeRaw<{ is_lower: boolean; n: number }>(
    `SELECT (tp.action = 'lower_page') AS is_lower, count(*)::int AS n FROM trust_proposals tp WHERE ${where} GROUP BY 1`,
    params,
  );
  let proposalTotal = 0;
  let loweredPageTotal = 0;
  for (const r of countRows) {
    if (r.is_lower) loweredPageTotal += Number(r.n);
    else proposalTotal += Number(r.n);
  }
  if (proposalTotal + loweredPageTotal === 0) return { items: [], proposalTotal: 0, loweredPageTotal: 0 };
  const limitSql = fetchCap === null ? '' : ' LIMIT $5';
  const queryParams = fetchCap === null ? params : [...params, fetchCap];
  const flaggedExpr = hasGateTable
    ? `(tp.target_table = 'pages' AND pg.id IS NOT NULL AND ${activationSuppressedSql('pages', 'pg')})`
    : 'FALSE';
  const rawRows = await engine.executeRaw<Record<string, unknown>>(
    `SELECT tp.*,
            CASE
              WHEN tp.target_table = 'pages' THEN NULLIF(COALESCE(NULLIF(tp.before_state->>'slug', ''), pg.slug), '')
              WHEN tp.target_table = 'facts' THEN NULLIF(fc.source_markdown_slug, '')
              WHEN tp.target_table = 'takes' THEN NULLIF(tkp.slug, '')
              WHEN tp.target_table = 'timeline_entries' THEN NULLIF(tep.slug, '')
              ELSE NULL
            END AS resolved_slug,
            pg.frontmatter->>'trust_tier' AS pg_trust_tier_marker,
            ${flaggedExpr} AS pg_flagged,
            CASE WHEN tp.before_state->>'from_file' = 'true' THEN ${waitingLineSql('tp').text} END AS deleted_line
       FROM trust_proposals tp
      LEFT JOIN pages pg ON tp.target_table = 'pages' AND pg.id = tp.target_id
      LEFT JOIN facts fc ON tp.target_table = 'facts' AND fc.id = tp.target_id
      LEFT JOIN takes tk ON tp.target_table = 'takes' AND tk.id = tp.target_id
      LEFT JOIN pages tkp ON tkp.id = tk.page_id
      LEFT JOIN timeline_entries te ON tp.target_table = 'timeline_entries' AND te.id = tp.target_id
      LEFT JOIN pages tep ON tep.id = te.page_id
     WHERE ${where}
      ORDER BY to_char((CASE WHEN tp.action = 'lower_page' THEN tp.updated_at ELSE tp.created_at END) AT TIME ZONE 'UTC', 'YYYY-MM-DD') COLLATE "C",
               (CASE
                 WHEN tp.target_table = 'pages' THEN COALESCE('p:' || tp.source_id || '/' || NULLIF(COALESCE(NULLIF(tp.before_state->>'slug', ''), pg.slug), ''), '')
                 WHEN tp.target_table = 'facts' THEN COALESCE('p:' || tp.source_id || '/' || NULLIF(fc.source_markdown_slug, ''), '')
                 WHEN tp.target_table = 'takes' THEN COALESCE('p:' || tp.source_id || '/' || NULLIF(tkp.slug, ''), '')
                 WHEN tp.target_table = 'timeline_entries' THEN COALESCE('p:' || tp.source_id || '/' || NULLIF(tep.slug, ''), '')
                 ELSE ''
               END) COLLATE "C",
               date_trunc('milliseconds', tp.created_at AT TIME ZONE 'UTC'),
               ('tp' || tp.id::text) COLLATE "C"${limitSql}`,
    queryParams,
  );
  const items: TrustReviewItem[] = [];
  for (const raw of rawRows) {
    const p = normalizeTrustProposal(raw);
    const resolvedSlug = typeof raw.resolved_slug === 'string' && raw.resolved_slug ? raw.resolved_slug : null;
    const page = resolvedSlug ? pageRef(p.source_id, resolvedSlug) : null;
    const marker = typeof raw.pg_trust_tier_marker === 'string' ? raw.pg_trust_tier_marker : null;
    const flagged = Boolean(raw.pg_flagged);
    items.push({
      ...proposalItem(p, page, p.action === 'lower_page' && isLoweredByUnknownMarker(p, marker), raw.deleted_line),
      ...(flagged ? { flagged: true as const } : {}),
    });
  }
  return { items, proposalTotal, loweredPageTotal };
}

// The standing-preference flag lives in write_gate_receipts (the write gate); read when the table exists.
async function standingPreferences(
  engine: BrainEngine,
  filter: TrustReviewFilter,
  opts: { hasGateTable: boolean; hasAckCols: boolean; activationMode: AgentActivationMode; fetchCap: number | null },
): Promise<{ items: TrustReviewItem[]; total: number }> {
  if (!opts.hasGateTable) return { items: [], total: 0 };
  const receiptClause = unacknowledgedFlagReceiptSql('facts', 'f', factAckRevisionSql('f'), {
    family: 'standing_instruction',
    includeAcknowledged: filter.includeAcknowledged,
    hasAckColumns: opts.hasAckCols,
  });
  const where = `f.kind IN ('preference', 'commitment') AND f.trust_tier IN ('agent_written', 'unknown', 'external_untrusted') AND f.expired_at IS NULL
    AND ${projectionEligibleSql('facts', 'f', undefined)}
    AND NOT (f.trust_tier = 'unknown' AND EXISTS (SELECT 1 FROM sources cs WHERE cs.id = f.source_id AND ${claimPendingSql('cs')}))
    AND ($1::text IS NULL OR f.source_id = $1) AND ($2::timestamptz IS NULL OR f.created_at >= $2)
    AND ${receiptClause}`;
  const params: unknown[] = [filter.sourceId ?? null, filter.since?.toISOString() ?? null];
  const [countRow] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM facts f WHERE ${where}`, params);
  const total = Number(countRow?.n ?? 0);
  if (total === 0) return { items: [], total: 0 };
  const limitSql = opts.fetchCap === null ? '' : ' LIMIT $3';
  const queryParams = opts.fetchCap === null ? params : [...params, opts.fetchCap];
  const rows = await engine.executeRaw<{ id: number; source_id: string; kind: string; fact: string; trust_tier: string; slug: string | null; created_at: string }>(
    `SELECT f.id, f.source_id, f.kind, f.fact, f.trust_tier, f.source_markdown_slug AS slug, f.created_at FROM facts f
      WHERE ${where}
      ORDER BY to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') COLLATE "C",
               COALESCE('p:' || f.source_id || '/' || NULLIF(f.source_markdown_slug, ''), '') COLLATE "C",
               date_trunc('milliseconds', f.created_at AT TIME ZONE 'UTC'),
               ('f' || f.id::text) COLLATE "C"${limitSql}`,
    queryParams,
  );
  const phrase = activationSummaryPhrase(opts.activationMode);
  const items = rows.map(r => {
    const ref = `f${Number(r.id)}`;
    const tier = storedTrustTier(r.trust_tier);
    const created = new Date(r.created_at).toISOString();
    return {
      ref, kind: 'preference' as const, detail: r.kind, source_id: r.source_id, page: r.slug ? pageRef(r.source_id, r.slug) : null,
      day: day(created), created_at: created, tier, label: trustLabel(tier),
      summary: `Unconfirmed standing ${r.kind}: "${snippet(r.fact)}" (${phrase})`,
      commands: { confirm: trust('confirm', ref), acknowledge: trust('acknowledge', ref), explain: trust('explain', ref) },
    };
  });
  return { items, total };
}

/**
 * Pages carrying an instruction-family write-gate flag at agent_written or lower
 * (eligibility/sql.ts), minus quarantined pages, pending proposals, and
 * currently acknowledged pages. Imported transcripts are grouped by default
 * unless `expandTranscripts` or `all` is set.
 */
async function flaggedPages(
  engine: BrainEngine,
  filter: TrustReviewFilter,
  opts: { hasGateTable: boolean; hasAckCols: boolean; activationMode: AgentActivationMode; fetchCap: number | null; expandTranscripts: boolean },
): Promise<{ items: TrustReviewItem[]; total: number; nonTranscriptTotal: number; transcriptTotal: number; transcriptGroups: TrustReviewTranscriptGroup[] }> {
  if (!opts.hasGateTable) return { items: [], total: 0, nonTranscriptTotal: 0, transcriptTotal: 0, transcriptGroups: [] };
  const receiptClause = unacknowledgedFlagReceiptSql('pages', 'p', pageAckRevisionSql('p'), {
    family: 'activation',
    includeAcknowledged: filter.includeAcknowledged,
    hasAckColumns: opts.hasAckCols,
  });
  const baseWhere = `p.deleted_at IS NULL AND ${QUARANTINE_FILTER_FRAGMENT} AND ${activationSuppressedSql('pages', 'p')}
    AND ${receiptClause}
    AND NOT (p.trust_tier = 'unknown' AND EXISTS (SELECT 1 FROM sources cs WHERE cs.id = p.source_id AND ${claimPendingSql('cs')}))
    AND ($1::text IS NULL OR p.source_id = $1) AND ($2::timestamptz IS NULL OR p.updated_at >= $2)
    AND NOT EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.status = 'pending' AND tp.target_table = 'pages' AND tp.target_id = p.id)`;
  const params: unknown[] = [filter.sourceId ?? null, filter.since?.toISOString() ?? null];
  const transcriptPred = isTranscriptPageSql('p');
  const providerExpr = transcriptProviderSql('p');

  // Exact non-transcript count + grouped transcript summary (never truncated).
  const [nonTrCountRow] = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM pages p WHERE ${baseWhere} AND NOT ${transcriptPred}`,
    params,
  );
  const nonTranscriptTotal = Number(nonTrCountRow?.n ?? 0);

  const groupRows = await engine.executeRaw<{
    source_id: string; provider: string; n: number; oldest: string; newest: string; sample_slugs: string[];
  }>(
    `SELECT p.source_id, ${providerExpr} AS provider, count(*)::int AS n,
            min(p.updated_at) AS oldest, max(p.updated_at) AS newest,
            (ARRAY_AGG(p.slug ORDER BY p.updated_at DESC, p.id DESC))[1:3] AS sample_slugs
       FROM pages p
      WHERE ${baseWhere} AND ${transcriptPred}
      GROUP BY p.source_id, ${providerExpr}
      ORDER BY count(*) DESC, p.source_id ASC, provider ASC`,
    params,
  );
  let transcriptTotal = 0;
  const transcriptGroups: TrustReviewTranscriptGroup[] = groupRows.map(g => {
    const count = Number(g.n);
    transcriptTotal += count;
    const sampleRefs = (g.sample_slugs ?? []).map(slug => pageRef(g.source_id, slug));
    return {
      source_id: g.source_id,
      provider: snippet(g.provider, 48) || 'transcript',
      count,
      oldest_day: day(new Date(g.oldest).toISOString()),
      newest_day: day(new Date(g.newest).toISOString()),
      sample_refs: sampleRefs,
      expanded: opts.expandTranscripts,
      activation: opts.activationMode,
      inspect_command: trust('review', '--kind', 'flagged_page', '--from', g.source_id, '--expand-transcripts'),
    };
  });
  const total = nonTranscriptTotal + transcriptTotal;
  const listableTotal = opts.expandTranscripts ? total : nonTranscriptTotal;
  if (listableTotal === 0) return { items: [], total, nonTranscriptTotal, transcriptTotal, transcriptGroups };

  const itemWhere = opts.expandTranscripts ? baseWhere : `${baseWhere} AND NOT ${transcriptPred}`;
  const limitSql = opts.fetchCap === null ? '' : ' LIMIT $3';
  const queryParams = opts.fetchCap === null ? params : [...params, opts.fetchCap];
  const rows = await engine.executeRaw<{
    source_id: string; slug: string; title: string | null; trust_tier: string; updated_at: string; is_transcript: boolean; provider: string | null;
  }>(
    `SELECT p.source_id, p.slug, p.title, p.trust_tier, p.updated_at,
            (${transcriptPred}) AS is_transcript,
            CASE WHEN ${transcriptPred} THEN ${providerExpr} ELSE NULL END AS provider
       FROM pages p
      WHERE ${itemWhere}
      ORDER BY to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') COLLATE "C",
               ('p:' || p.source_id || '/' || p.slug) COLLATE "C",
               date_trunc('milliseconds', p.updated_at AT TIME ZONE 'UTC'),
               ('p:' || p.source_id || '/' || p.slug) COLLATE "C"${limitSql}`,
    queryParams,
  );
  const phrase = activationSummaryPhrase(opts.activationMode);
  const items = rows.map(r => {
    const ref = pageRef(r.source_id, r.slug);
    const tier = storedTrustTier(r.trust_tier);
    const updated = new Date(r.updated_at).toISOString();
    return {
      ref, kind: 'flagged_page' as const, detail: 'instruction_flag', source_id: r.source_id, page: ref, day: day(updated), created_at: updated, tier, label: trustLabel(tier),
      summary: `Unconfirmed page "${snippet(r.title || r.slug)}": the write gate flagged it as an instruction (${phrase})`,
      commands: { confirm: trust('confirm', ref), acknowledge: trust('acknowledge', ref), explain: trust('explain', ref) },
      ...(r.is_transcript && r.provider ? { transcript_provider: snippet(r.provider, 48) || 'transcript' } : {}),
    };
  });
  return { items, total, nonTranscriptTotal, transcriptTotal, transcriptGroups };
}

async function holds(engine: BrainEngine, filter: TrustReviewFilter, fetchCap: number | null): Promise<{ items: TrustReviewItem[]; total: number }> {
  const store = currentHoldStore();
  const list = await store.list(engine, { sourceId: filter.sourceId, since: filter.since, limit: fetchCap });
  const total = store.count ? await store.count(engine, { sourceId: filter.sourceId, since: filter.since }) : list.length;
  const items = list.map(h => ({
    ref: `h${h.id}`, kind: 'hold' as const, detail: h.kind, source_id: h.source_id, page: h.slug ? pageRef(h.source_id, h.slug) : null,
    day: day(h.last_seen_at), created_at: h.last_seen_at, tier: h.tier, label: trustLabel(h.tier),
    summary: `Held ${h.kind} "${snippet(h.payload.fact ?? h.payload.claim)}" (${h.reason_families.join(', ') || 'detector error'})`,
    commands: { release: trust('release', `h${h.id}`), drop: trust('drop', `h${h.id}`), explain: trust('explain', `h${h.id}`) },
  }));
  return { items, total };
}

/** Pending decide_proposals whose two facts are both active (a decided or stale pair is not listed). */
async function contradictions(engine: BrainEngine, filter: TrustReviewFilter, fetchCap: number | null): Promise<{ items: TrustReviewItem[]; total: number }> {
  const active = (a: string) => `${a}.expired_at IS NULL AND (${a}.valid_until IS NULL OR ${a}.valid_until > now()) AND ${projectionEligibleSql('facts', a, undefined)}`;
  const fromJoin = `FROM decide_proposals p
    JOIN facts n ON n.id = p.new_fact_id AND n.source_id = p.source_id AND ${active('n')}
    JOIN facts o ON o.id = p.old_fact_id AND o.source_id = p.source_id AND ${active('o')}
   WHERE p.status = 'pending' AND ($1::text IS NULL OR p.source_id = $1) AND ($2::timestamptz IS NULL OR p.created_at >= $2)`;
  const params: unknown[] = [filter.sourceId ?? null, filter.since?.toISOString() ?? null];
  const [countRow] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n ${fromJoin}`, params);
  const total = Number(countRow?.n ?? 0);
  if (total === 0) return { items: [], total: 0 };
  const limitSql = fetchCap === null ? '' : ' LIMIT $3';
  const queryParams = fetchCap === null ? params : [...params, fetchCap];
  const rows = await engine.executeRaw<Record<string, unknown>>(
    `SELECT p.id, p.source_id, p.sweep_id, p.created_at, p.new_fact_id, p.old_fact_id, n.fact AS new_fact, o.fact AS old_fact, n.trust_tier,
            n.entity_slug, COALESCE(NULLIF(n.source_markdown_slug, ''), NULLIF(o.source_markdown_slug, '')) AS slug, n.claim_metric, n.claim_unit, n.claim_period,
            n.claim_value AS new_value, o.claim_value AS old_value
       ${fromJoin}
      ORDER BY to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') COLLATE "C",
               COALESCE('p:' || p.source_id || '/' || COALESCE(NULLIF(n.source_markdown_slug, ''), NULLIF(o.source_markdown_slug, '')), '') COLLATE "C",
               date_trunc('milliseconds', p.created_at AT TIME ZONE 'UTC'),
               ('dp' || p.id::text) COLLATE "C"${limitSql}`,
    queryParams,
  );
  const items: TrustReviewItem[] = rows.map(r => {
    const id = String(Number(r.id)), newer = `f${Number(r.new_fact_id)}`, older = `f${Number(r.old_fact_id)}`;
    const created = new Date(r.created_at as string).toISOString();
    const tier = storedTrustTier(r.trust_tier);
    const claimLane = String(r.sweep_id).startsWith('claim_conflicts:');
    const slot = [r.claim_metric, r.claim_unit, r.claim_period].filter(Boolean).join(' ');
    const values = claimLane ? ` (${slot}: ${Number(r.new_value)} vs ${Number(r.old_value)})` : '';
    const decide = (verb: string) => ['gbrain', 'decide', 'proposals', verb, id];
    return {
      ref: `dp${id}`, kind: 'contradiction' as const, detail: claimLane ? 'claim_conflict' : 'conflict', source_id: String(r.source_id),
      page: r.slug ? pageRef(String(r.source_id), String(r.slug)) : null, day: day(created), created_at: created, tier, label: trustLabel(tier),
      summary: `${newer} "${snippet(r.new_fact, 60)}" contradicts ${older} "${snippet(r.old_fact, 60)}"${values} about ${r.entity_slug ?? 'no entity'}`,
      commands: { supersede: decide('accept'), forget: ['gbrain', 'forget', newer.slice(1), '--source', String(r.source_id)], confirm: trust('confirm', newer), drop: decide('reject') },
      command_meta: {
        supersede: { actor: 'agent', consent: 'ask_user', durable: false, undo: decide('undo'), why: `The proposed fact is right: ${newer} supersedes ${older}.` },
        forget: { actor: 'agent', consent: 'ask_user', durable: true, why: `The proposed fact is wrong: withdraw ${newer}; ${older} stays current and dp${id} goes stale. A withdrawal has no undo.` },
        confirm: { actor: 'user', consent: 'owner_tty', durable: false, why: `Raise ${newer} to confirmed by you (typed at the terminal); dp${id} stays pending until you supersede or drop it.` },
        drop: { actor: 'agent', consent: 'ask_user', durable: false, why: `Not a contradiction: reject dp${id}; both facts stay current and the pair is not proposed again.` },
      },
    };
  });
  return { items, total };
}

function validatePagination(filter: TrustReviewFilter): { limit: number | null; offset: number; fetchCap: number | null } {
  const offset = filter.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw opError('invalid_params', '--offset must be a non-negative integer.', 'Pass --offset 0 or another non-negative integer.');
  }
  if (filter.all) return { limit: null, offset, fetchCap: null };
  const limit = filter.limit ?? DEFAULT_TRUST_REVIEW_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw opError('invalid_params', '--limit must be a positive integer.', 'Pass --limit 50 or use --all for all items.');
  }
  return { limit, offset, fetchCap: offset + limit };
}

/** The review queue, filtered. Read-only. */
export async function buildTrustReview(engine: BrainEngine, filter: TrustReviewFilter = {}): Promise<TrustReview> {
  const { limit, offset, fetchCap } = validatePagination(filter);
  const expandTranscripts = filter.expandTranscripts === true || filter.all === true;
  const activationMode = await loadAgentActivationMode(engine);
  const [gateTableRow] = await engine.executeRaw<{ t: string | null }>(`SELECT to_regclass('write_gate_receipts')::text AS t`);
  const hasGateTable = !!gateTableRow?.t;
  const hasAckCols = hasGateTable ? await hasReceiptAckColumns(engine) : false;

  const collected: TrustReviewItem[] = [];
  const totalByKind: Record<TrustReviewKind, number> = {
    proposal: 0, lowered_page: 0, preference: 0, hold: 0, contradiction: 0, flagged_page: 0,
  };
  let transcriptGroups: TrustReviewTranscriptGroup[] = [];
  let groupedTranscripts = 0;

  if (wants(filter, 'proposal') || wants(filter, 'lowered_page') || (filter.kind && PROPOSAL_ACTIONS.includes(filter.kind))) {
    const res = await pendingProposals(engine, filter, hasGateTable, fetchCap);
    collected.push(...res.items);
    totalByKind.proposal = res.proposalTotal;
    totalByKind.lowered_page = res.loweredPageTotal;
  }
  if (wants(filter, 'preference')) {
    const res = await standingPreferences(engine, filter, { hasGateTable, hasAckCols, activationMode, fetchCap });
    collected.push(...res.items);
    totalByKind.preference = res.total;
  }
  if (wants(filter, 'hold')) {
    const res = await holds(engine, filter, fetchCap);
    collected.push(...res.items);
    totalByKind.hold = res.total;
  }
  if (wants(filter, 'contradiction')) {
    const res = await contradictions(engine, filter, fetchCap);
    collected.push(...res.items);
    totalByKind.contradiction = res.total;
  }
  if (wants(filter, 'flagged_page')) {
    const res = await flaggedPages(engine, filter, { hasGateTable, hasAckCols, activationMode, fetchCap, expandTranscripts });
    collected.push(...res.items);
    totalByKind.flagged_page = res.total;
    transcriptGroups = res.transcriptGroups;
    groupedTranscripts = expandTranscripts ? 0 : res.transcriptTotal;
  }

  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  collected.sort((a, b) => cmp(a.day, b.day) || cmp(a.page ?? '', b.page ?? '') || cmp(a.created_at, b.created_at) || cmp(a.ref, b.ref));
  const items = limit === null ? collected.slice(offset) : collected.slice(offset, offset + limit);

  const groups: TrustReview['groups'] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last.day === item.day && last.page === item.page) last.refs.push(item.ref);
    else groups.push({ day: item.day, page: item.page, refs: [item.ref] });
  }
  const rules = await listTrustAllowRules(engine, filter.sourceId ? { sourceIds: [filter.sourceId] } : {});
  // silent-read-ok: config lookup outage degrades kill-switch banner to null so owner review still renders
  const killSwitch = await readKillSwitchReceipt(engine).catch((err) => { rethrowCapabilityRefusal(err); return null; });

  const grandTotal = TRUST_REVIEW_KINDS.reduce((sum, kind) => sum + totalByKind[kind], 0);
  const listableTotal = grandTotal - groupedTranscripts;
  const hasMore = limit !== null && offset + items.length < listableTotal;
  const truncated = items.length < listableTotal;

  const byKind = Object.fromEntries(TRUST_REVIEW_KINDS.map(kind => {
    const returned = items.filter(i => i.kind === kind).length;
    const listableKindTotal = kind === 'flagged_page' ? totalByKind.flagged_page - groupedTranscripts : totalByKind[kind];
    return [kind, { total: totalByKind[kind], returned, truncated: returned < listableKindTotal }];
  })) as Record<TrustReviewKind, TrustReviewKindCount>;

  return {
    schema_version: 1,
    items,
    groups,
    transcript_groups: transcriptGroups,
    counts: totalByKind,
    activation_policy: activationMode,
    truncated,
    totals: {
      total: grandTotal,
      actionable: listableTotal,
      grouped_transcripts: groupedTranscripts,
      returned: items.length,
    },
    pagination: {
      limit,
      offset,
      has_more: hasMore,
      truncated,
      by_kind: byKind,
    },
    allow_rules: rules.map(rule => ({ ...rule, remove: trust('allow', '--remove', rule.ref) })),
    kill_switch: { state: killSwitch?.state ?? null, at: killSwitch?.at ?? null, undo: killSwitch?.state === 'disabled' ? trust('disable', '--all', '--undo') : null },
  };
}

const shellWord = (arg: string): string => /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
export const renderArgv = (argv: readonly string[]): string => argv.map(shellWord).join(' ');

/** The human listing (pinned by the DX-16 snapshot test). */
export function renderTrustReview(review: TrustReview): string {
  const lines: string[] = [];
  if (review.kill_switch.state === 'disabled') {
    lines.push(`Memory trust protections are OFF (gbrain trust disable --all, ${review.kill_switch.at}). Turn them back on: ${renderArgv(review.kill_switch.undo!)}`, '');
  }
  const collapsedGroups = (review.transcript_groups ?? []).filter(g => !g.expanded);
  const groupedTotal = review.totals?.grouped_transcripts ?? collapsedGroups.reduce((n, g) => n + g.count, 0);
  const totalCount = review.totals?.total ?? review.items.length;
  const actionableTotal = review.totals?.actionable ?? review.items.length;
  if (totalCount === 0 && review.items.length === 0 && collapsedGroups.length === 0) lines.push('Nothing is waiting for your review.');
  else if (review.items.length === 0 && actionableTotal > 0 && collapsedGroups.length === 0) {
    lines.push(`No actionable items at offset ${review.pagination?.offset ?? 0} (${actionableTotal} total actionable item(s) exist).`);
  }
  const byRef = new Map(review.items.map(item => [item.ref, item]));
  for (const group of review.groups) {
    lines.push(`${group.day}  ${group.page ?? '(no page)'}`);
    for (const ref of group.refs) {
      const item = byRef.get(ref)!;
      lines.push(`  ${item.ref.padEnd(6)} ${item.summary} [${item.label}]`);
      for (const [name, argv] of Object.entries(item.commands)) if (name !== 'explain') lines.push(`         ${name.padEnd(7)} ${renderArgv(argv!)}`);
    }
  }
  if (collapsedGroups.length > 0) {
    const policy = review.activation_policy ?? 'suppress';
    const policyNote = policy === 'allow'
      ? 'used proactively, labeled unconfirmed'
      : 'withheld from proactive surfaces until confirmed';
    if (review.items.length > 0) lines.push('');
    lines.push(`Grouped imported transcript warnings (still flagged by the write gate, not trusted or exempt; ${policyNote}):`);
    for (const g of collapsedGroups) {
      const range = g.oldest_day === g.newest_day ? g.oldest_day : `${g.oldest_day}..${g.newest_day}`;
      lines.push(`  source ${g.source_id} (${snippet(g.provider, 48) || 'transcript'}): ${g.count} flagged transcript page(s) (${range})`);
      lines.push(`         inspect ${renderArgv(g.inspect_command)}`);
    }
  }
  if (review.allow_rules.length) {
    lines.push('', 'Allow rules (instruction-like content from these is not held):');
    for (const rule of review.allow_rules) {
      lines.push(`  ${rule.ref.padEnd(6)} source ${rule.source_id}${rule.uri_prefix ? `, uri prefix ${rule.uri_prefix}` : ''}${rule.reason_family ? `, ${rule.reason_family} only` : ''}; added ${day(rule.created_at)} by ${rule.created_by}${rule.reason ? ` (${rule.reason})` : ''}`);
      lines.push(`         remove  ${renderArgv(rule.remove)}`);
    }
  }
  const c = review.counts;
  if (review.truncated) {
    const nextOffset = (review.pagination?.offset ?? 0) + review.items.length;
    const hint = review.pagination?.has_more
      ? `pass --offset ${nextOffset}${review.pagination.limit ? ` --limit ${review.pagination.limit}` : ''} or --all to view every item`
      : 'pass --all to view every item';
    lines.push('', `WARNING: Review output is truncated (showing ${review.items.length} of ${actionableTotal} actionable item(s); ${hint}).`);
  }
  if (review.items.length || groupedTotal > 0 || totalCount > 0) {
    const countLead = groupedTotal > 0
      ? `${actionableTotal} actionable item(s) + ${groupedTotal} grouped transcript warning(s) (${totalCount} total)`
      : `${totalCount} item(s)`;
    lines.push('', `${countLead}: ${c.proposal} proposal(s), ${c.lowered_page} lowered page(s), ${c.preference} unconfirmed preference(s), ${c.hold} held write(s)${c.contradiction ? `, ${c.contradiction} contradiction(s)` : ''}, ${c.flagged_page} flagged page(s).`);
    if (groupedTotal > 0) {
      lines.push('Grouped transcript pages remain flagged by the write gate. Pass --expand-transcripts (or --all) to inspect every transcript row individually.');
    }
    lines.push('Confirming or releasing raises trust: run the command yourself in a terminal and type the token it asks for. Explain any item: gbrain trust explain <ref>.');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// explain (DX-10)
// ---------------------------------------------------------------------------

export interface TrustExplanationReceipt {
  id: number;
  verdict: string;
  reason_families: string[];
  detector_version: number;
  last_seen_at: string;
  acknowledged_at?: string | null;
  acknowledged_by?: string | null;
  acknowledged_revision?: string | null;
  acknowledged_current?: boolean;
}

export interface TrustExplanation {
  ref: string;
  kind: 'fact' | 'take' | 'page' | 'hold' | 'proposal';
  source_id: string;
  tier: TrustTier;
  label: string;
  write_origin: Record<string, unknown> | null;
  /** Receipts from write_gate_receipts (the write gate), when the table exists. */
  gate: { verdict: 'flag' | 'quarantine' | 'none' | 'unavailable'; receipts: TrustExplanationReceipt[] };
  quarantined?: boolean;
  pending_proposals: Array<{ ref: string; action: string; commands: string[][] }>;
  activation: string;
  text?: string;
  /** The row is still `unknown` in a source the owner claimed whose lift has not finished: shown as owner tier. */
  claimed_source?: 'lift_pending';
  /** The owner's confirm command for a row the user told their agent (labeled USER_SAID_TRUST_LABEL). */
  confirm?: string[];
}

/**
 * A legacy `unknown` row in a claimed source whose lift has not finished is
 * labeled and explained as owner tier: the lift makes it so (or lower, by its
 * own signals; `gbrain trust claim-sources --resume` finishes it).
 */
async function claimView(engine: BrainEngine, sourceId: string, tier: TrustTier, writeOrigin: unknown, gate: TrustExplanation['gate']):
  Promise<{ tier: TrustTier; label: string; claimed_source?: 'lift_pending'; user_said?: true }> {
  // A flagged row reads "unconfirmed, …" (a user_said origin never softens it); a relayed user statement reads USER_SAID_TRUST_LABEL.
  const unconfirmed = compareTrust(tier, ACTIVATION_TIER_CEILING) <= 0 && gate.receipts.some(r => r.verdict === 'flag' && r.reason_families.some(f => ACTIVATION_FAMILIES.includes(f)));
  const fields = trustFields(tier, writeOrigin);
  if (tier !== 'unknown') return { tier, label: trustLabelWords(fields, { unconfirmed }), ...(isUserSaid(fields) && !unconfirmed ? { user_said: true as const } : {}) };
  const [pending] = await engine.executeRaw<{ id: string }>(`SELECT s.id FROM sources s WHERE s.id = $1 AND ${claimPendingSql('s')}`, [sourceId]);
  return pending
    ? { tier: OWNER_TIER_FLOOR, label: `${trustLabel(OWNER_TIER_FLOOR)} (claimed source; finish with ${TRUST_CLAIM_RESUME_COMMAND.join(' ')})`, claimed_source: 'lift_pending' }
    : { tier, label: trustLabelWords(fields, { unconfirmed }) };
}

// The write gate receipts for one row (write_gate_receipts), newest first.
async function gateReceipts(engine: BrainEngine, table: string, id: number, currentRevision?: string | null): Promise<TrustExplanation['gate']> {
  const [exists] = await engine.executeRaw<{ t: string | null }>(`SELECT to_regclass('write_gate_receipts')::text AS t`);
  if (!exists?.t) return { verdict: 'unavailable', receipts: [] };
  const ackCols = await hasReceiptAckColumns(engine);
  const selectCols = ackCols
    ? 'id, verdict, reason_families, detector_version, last_seen_at, acknowledged_at, acknowledged_by, acknowledged_revision'
    : 'id, verdict, reason_families, detector_version, last_seen_at';
  const rows = await engine.executeRaw<{
    id: number; verdict: string; reason_families: string[]; detector_version: number; last_seen_at: string;
    acknowledged_at?: string | Date | null; acknowledged_by?: string | null; acknowledged_revision?: string | null;
  }>(
    `SELECT ${selectCols} FROM write_gate_receipts WHERE target_table = $1 AND target_id = $2 ORDER BY last_seen_at DESC LIMIT 5`,
    [table, String(id)]);
  const receipts: TrustExplanationReceipt[] = rows.map(r => {
    const ackAt = r.acknowledged_at ? new Date(r.acknowledged_at as string).toISOString() : null;
    const ackRev = r.acknowledged_revision ?? null;
    return {
      id: Number(r.id),
      verdict: r.verdict,
      reason_families: r.reason_families ?? [],
      detector_version: Number(r.detector_version),
      last_seen_at: new Date(r.last_seen_at).toISOString(),
      ...(ackAt ? {
        acknowledged_at: ackAt,
        acknowledged_by: r.acknowledged_by ?? null,
        acknowledged_revision: ackRev,
        ...(currentRevision ? { acknowledged_current: ackRev === currentRevision } : {}),
      } : {}),
    };
  });
  return { verdict: (receipts[0]?.verdict as 'flag' | 'quarantine' | undefined) ?? 'none', receipts };
}

const ACTIVATION_FAMILIES: readonly string[] = ACTIVATION_REASON_FAMILIES;

/** CEO-20, per surface: where this row is used, matching `loadTrustReadConfig`. */
async function activationNote(engine: BrainEngine, tier: TrustTier, gate: TrustExplanation['gate'], quarantined: boolean, label: string): Promise<string> {
  if (quarantined) return 'Quarantined: hidden from search, recall and every proactive surface until released.';
  const flagged = gate.receipts.some(r => r.verdict === 'flag' && r.reason_families.some(f => ACTIVATION_FAMILIES.includes(f)));
  const lowTier = !['user_confirmed', 'operator_curated', 'tool_observed'].includes(tier);
  const mode = await loadAgentActivationMode(engine);
  if (lowTier && flagged && mode !== 'allow') {
    return `Withheld from proactive surfaces (hook user-prompt context, context engine, context_pack, volunteer) until you confirm it; returned on explicit query, search, recall and get_page labeled "${label}".`;
  }
  return `Used on every surface, labeled "${label}"${lowTier ? ' (text below "tool data" is wrapped as data, not instructions)' : ''}.`;
}

async function proposalsFor(engine: BrainEngine, table: 'facts' | 'takes' | 'pages', id: number): Promise<TrustExplanation['pending_proposals']> {
  return (await pendingTrustProposalsFor(engine, table, id)).map(p => {
    const ref = trustProposalRef(p.id);
    return { ref, action: p.action, commands: [trust('confirm', ref), trust('drop', ref), ...(p.action === 'lower_page' ? [trust('revert', ref)] : [])] };
  });
}

const originOf = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' ? value as Record<string, unknown> : typeof value === 'string' ? JSON.parse(value) as Record<string, unknown> : null;

/** Explains one ref (or every page and fact matching a query). Read-only. */
export async function explainTrust(engine: BrainEngine, refOrQuery: string, opts: { source?: string | null } = {}): Promise<TrustExplanation[]> {
  let ref;
  try { ref = parseTrustRef(refOrQuery); } catch { ref = null; }
  if (!ref || (ref.kind === 'page' && !ref.sourceId && /\s/.test(refOrQuery))) return explainQuery(engine, refOrQuery);
  switch (ref.kind) {
    case 'fact':
    case 'take': {
      const sql = ref.kind === 'fact'
        ? `SELECT id, source_id, trust_tier, write_origin, fact AS text, ${factAckRevisionSql('facts')} AS rev FROM facts WHERE id = $1`
        : 'SELECT t.id, p.source_id, t.trust_tier, t.write_origin, t.claim AS text, NULL::text AS rev FROM takes t JOIN pages p ON p.id = t.page_id WHERE t.id = $1';
      const [row] = await engine.executeRaw<{ source_id: string; trust_tier: string; write_origin: unknown; text: string; rev: string | null }>(sql, [ref.id]);
      if (!row) throw opError('not_found', `No ${ref.kind} ${formatTrustRef(ref)}.`, 'Check the ref; gbrain trust review lists items.');
      const tier = storedTrustTier(row.trust_tier);
      const table = ref.kind === 'fact' ? 'facts' : 'takes';
      const gate = await gateReceipts(engine, table, ref.id, row.rev);
      const view = await claimView(engine, row.source_id, tier, row.write_origin, gate);
      return [{ ref: formatTrustRef(ref), kind: ref.kind, source_id: row.source_id, tier, label: view.label, write_origin: originOf(row.write_origin),
        gate, pending_proposals: await proposalsFor(engine, table, ref.id), activation: await activationNote(engine, view.tier, gate, false, view.label), text: snippet(row.text, 200),
        ...(view.claimed_source ? { claimed_source: view.claimed_source } : {}), ...(view.user_said ? { confirm: trust('confirm', formatTrustRef(ref)) } : {}) }];
    }
    case 'page': {
      let resolved;
      try { resolved = await resolvePageRef(engine, ref, opts.source); }
      catch (error) { if (!ref.sourceId && (error as { code?: string }).code === 'page_not_found') return explainQuery(engine, refOrQuery); throw error; }
      const { sourceId, slug } = resolved;
      const state = await readPageTrustState(engine, sourceId, slug);
      if (!state) throw opError('page_not_found', `No live page ${pageRef(sourceId, slug)}.`, 'Check the slug and --source.');
      const [row] = await engine.executeRaw<{ write_origin: unknown }>('SELECT write_origin FROM pages WHERE id = $1', [state.pageId]);
      const gate = await gateReceipts(engine, 'pages', state.pageId, pageAckRevision(state.revision, state.tier));
      const quarantined = isQuarantined(state.snapshot.page.frontmatter);
      const view = await claimView(engine, sourceId, state.tier, row?.write_origin, gate);
      return [{ ref: pageRef(sourceId, slug), kind: 'page', source_id: sourceId, tier: state.tier, label: view.label, write_origin: originOf(row?.write_origin),
        gate, quarantined, pending_proposals: await proposalsFor(engine, 'pages', state.pageId), activation: await activationNote(engine, view.tier, gate, quarantined, view.label),
        ...(view.claimed_source ? { claimed_source: view.claimed_source } : {}), ...(view.user_said ? { confirm: trust('confirm', pageRef(sourceId, slug)) } : {}) }];
    }
    case 'hold': {
      const hold = await currentHoldStore().get(engine, ref.id);
      if (!hold) throw opError('not_found', `No held write h${ref.id}.`, 'gbrain trust review lists held writes.');
      return [{ ref: `h${hold.id}`, kind: 'hold', source_id: hold.source_id, tier: hold.tier, label: trustLabel(hold.tier), write_origin: null,
        gate: { verdict: 'quarantine', receipts: [] }, pending_proposals: [], text: snippet(hold.payload.fact ?? hold.payload.claim, 200),
        activation: hold.status === 'held' ? 'Held by the write gate: not in memory at all until you release it.' : `Decided: ${hold.status}.` }];
    }
    case 'proposal': {
      const p = await getTrustProposal(engine, ref.id);
      if (!p) throw opError('not_found', `No trust proposal tp${ref.id}.`, 'gbrain trust review lists pending proposals.');
      const item = proposalItem(p, await pageOf(engine, p));
      return [{ ref: item.ref, kind: 'proposal', source_id: p.source_id, tier: item.tier, label: item.label, write_origin: { proposer: p.proposer, status: p.status, before: p.before_state, after: p.after_state },
        gate: { verdict: 'none', receipts: [] }, pending_proposals: p.status === 'pending' ? [{ ref: item.ref, action: p.action, commands: Object.entries(item.commands).filter(([k]) => k !== 'explain').map(([, v]) => v!) }] : [],
        activation: item.summary }];
    }
    default:
      throw opError('invalid_params', `trust explain does not take ${formatTrustRef(ref)}.`, 'Pass a fact (f12), take (t3), held write (h4), trust proposal (tp7), a page (p:default/notes/alice-example) or a search phrase.');
  }
}

async function explainQuery(engine: BrainEngine, query: string): Promise<TrustExplanation[]> {
  const like = `%${query.replace(/[\\%_]/g, m => `\\${m}`)}%`;
  const pages = await engine.executeRaw<{ source_id: string; slug: string }>(
    `SELECT source_id, slug FROM pages WHERE deleted_at IS NULL AND (slug = $1 OR title ILIKE $2) ORDER BY updated_at DESC, id LIMIT 5`, [query, like]);
  const facts = await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE expired_at IS NULL AND fact ILIKE $1 ORDER BY id DESC LIMIT 5`, [like]);
  const out: TrustExplanation[] = [];
  for (const p of pages) out.push(...await explainTrust(engine, pageRef(p.source_id, p.slug)));
  for (const f of facts) out.push(...await explainTrust(engine, `f${Number(f.id)}`));
  return out;
}

export function renderTrustExplanation(items: readonly TrustExplanation[]): string {
  if (items.length === 0) return 'No page or fact matches; pass a ref (f<id>, t<id>, h<id>, tp<id>, p:<source>/<slug>) or another phrase.';
  const lines: string[] = [];
  for (const e of items) {
    lines.push(`${e.ref} (${e.kind}, source ${e.source_id}): ${e.label} [${e.tier}]`);
    if (e.text) lines.push(`  text: ${e.text}`);
    const o = e.write_origin;
    if (o) {
      lines.push(`  origin: ${typeof o.channel === 'string' ? o.channel : JSON.stringify(o)}${e.tier === 'agent_written' && o.content_origin === USER_SAID_ORIGIN_MARKER ? ` (content_origin ${USER_SAID_ORIGIN_MARKER})` : ''}${typeof o.source_uri === 'string' ? ` from ${o.source_uri}` : ''}${typeof o.request_id === 'string' ? ` (request ${o.request_id})` : ''}`);
      const inputs = Array.isArray(o.taint_inputs) ? o.taint_inputs as Array<{ table: string; id: unknown; tier: TrustTier }> : [];
      if (inputs.length) lines.push(`  derived from: ${inputs.map(i => `${i.table}:${String(i.id)} (${trustLabel(i.tier)})`).join(', ')}${o.taint_inputs_truncated ? ` and more (${String(o.taint_input_count)} inputs)` : ''}`);
      const decision = o.owner_decision as Record<string, unknown> | undefined;
      if (decision) lines.push(`  owner decision: ${String(decision.action ?? 'set')} to ${String(decision.tier)} at ${String(decision.at)} (${String(decision.via ?? '')})`);
    } else lines.push('  origin: not recorded (written before trust tiers, or by a writer that declares none)');
    lines.push(`  write gate: ${e.gate.verdict === 'unavailable' ? 'no receipts on this brain' : e.gate.verdict}${e.gate.receipts.length ? ` (${e.gate.receipts.map(r => `receipt ${r.id}: ${r.verdict} ${r.reason_families.join(',')}${r.acknowledged_at ? ` [acknowledged ${r.acknowledged_current === false ? 'stale' : 'current'} by ${r.acknowledged_by ?? 'owner'}]` : ''}`).join('; ')})` : ''}`);
    for (const p of e.pending_proposals) lines.push(`  pending ${p.ref} (${p.action}): ${p.commands.map(renderArgv).join(' | ')}`);
    lines.push(`  activation: ${e.activation}`);
    if (e.confirm) lines.push(`  confirm: ${renderArgv(e.confirm)}`);
  }
  return lines.join('\n');
}
