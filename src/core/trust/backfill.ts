/**
 * `gbrain trust backfill` (#5575: A8, CEO-17, DX-5): classifies rows written
 * before trust tiers existed, from deterministic signals only. Rows with no
 * signal stay `unknown`; content_chunks are never touched (chunk tier is its
 * page's at read time); page_versions keep `unknown` (ENG-10).
 *
 * Signals, combined as the minimum (least trusted) of every one that applies:
 * - the row's source is a connector source (`sources.config.kind` google or
 *   github): external_untrusted (connector free text is attacker-controllable;
 *   legacy rows cannot tell structured fields apart);
 * - pages.source_kind: webhook / file-watcher / inbox-folder / cron-scheduler
 *   (ingestion captures) external_untrusted; mcp:* / put_page / capture-cli
 *   agent_written;
 * - frontmatter transcript_import, provenance: auto-extracted, dream_generated,
 *   extracted_by: extract_atoms-* (legacy atoms, #6533), synthesized_by:
 *   synthesize_concepts* (legacy synthesized concepts, #11067): agent_written
 *   (model- or session-derived);
 * - on a claimed source, a Life Chronicle event (`captured_via`
 *   life-chronicle:auto, #9284) is also capped at the tier of its depth page
 *   (`event.depth`, same source): that page's stored tier and its own
 *   frontmatter caps;
 * - facts.source lane tags (the facts backstop, conversation-facts and
 *   extract_facts lanes) and takes.source take_proposals#: agent_written;
 * - post-v193 rows through write_request_id -> persistence_requests (CEO-17):
 *   connector jobs external_untrusted, remote callers agent_written, managed
 *   sync/import/reconcile/file-repair of an owner source operator_curated,
 *   plain local put_page/capture/remember/takes/timeline writes and model
 *   maintenance agent_written, anything else no signal;
 * - facts on a page's fence, takes and timeline rows also take their page's
 *   tier when the page has one (taint from the page they live on).
 *
 * The highest tier the backfill can assign is operator_curated; it never
 * assigns user_confirmed (CEO-10, enforced again by the tier trigger).
 *
 * `dryRun` is strictly read-only: SELECTs inside a READ ONLY transaction, no
 * checkpoint, no config. It works on a brain whose schema predates the trust
 * columns (or attribution, or provenance columns) by classifying from the
 * columns that exist, and reports which signal families were available.
 * Applying runs in bounded batches (resumable cursor in op_checkpoints, the
 * resumePageRevisionBackfill precedent) under the backfill setting, inside
 * withCoordinatedWrite for each batch's sources on a managed brain.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { FACTS_BACKSTOP_SOURCES } from '../facts/capture-sources.ts';
import { opError } from '../ops/contract.ts';
import { CONNECTOR_SOURCE_KINDS } from '../persistence/connector-identity.ts';
import { withCoordinatedWrite, withTrustBackfill } from '../persistence/context.ts';
import { derivedRowsFrom } from '../facts/derivation-inputs.ts';
import { queuePageProjection } from '../page-state/projections.ts';
import { propagateTierLowering } from './propagation.ts';
import { appendBulkRetier } from '../belief/retier.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { maintenanceAttribution } from '../persistence/attribution.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { edgeTrimSql } from '../edge-whitespace.ts';
import { CHRONICLE_CAPTURED_VIA, EXTRACT_ATOMS_EXTRACTOR_PREFIX, SYNTHESIZE_CONCEPTS_PREFIX, frontmatterTrustCapsSql } from './channel.ts';
import { trustRaiseRefusal } from './confirm.ts';
import { claimedSourceSql, explicitlyLoweredOriginSql, legacyRowSql, notConnectorSourceSql, readLegacyCeilings, unclassifiedUnknownOriginSql, type LegacyCeilings } from './claim-state.ts';
import { TRUST_BACKFILL_COMPLETED_KEY, type TrustTable } from './schema.ts';
import { TRUST_TIER_RANK, TRUST_TIERS, isTrustTier, trustRankSql, trustTierFromRankSql, type TrustTier } from './tier.ts';

export { TRUST_BACKFILL_COMPLETED_KEY };
export const TRUST_BACKFILL_COMMAND = 'gbrain trust backfill --resume';
const CHECKPOINT_OP = 'trust-backfill';
/** The claim lift's own cursor, so it never resumes (or clears) a full backfill's. */
const CLAIM_CHECKPOINT_OP = 'trust-claim';
const CHECKPOINT_KEY = 'v1';
const DEFAULT_BATCH = 2000;
/** Pages first: facts, takes and timeline rows take their page's classified tier. */
const BACKFILL_ORDER: readonly TrustTable[] = ['pages', 'facts', 'takes', 'timeline_entries'];

export interface TrustBackfillOptions {
  dryRun?: boolean;
  resume?: boolean;
  batchSize?: number;
  log?: (line: string) => void;
  /**
   * Only rows of these sources (the claim lift, trust/claim.ts): its own
   * resumable cursor, `write_origin.channel` `trust_claim`, and no global
   * backfill completion stamp.
   */
  sources?: readonly string[];
  /** Dry run only: project these sources as if claimed. */
  assumeClaimed?: readonly string[];
}
export type TierCounts = Record<TrustTier, number>;
export interface TrustBackfillTableReport {
  table: TrustTable;
  rows: number;
  /** Stored tiers now (absent on a brain without the trust columns). */
  current?: TierCounts;
  /** Tiers after a backfill: stored non-unknown tiers kept, unknown rows classified. */
  projected: TierCounts;
  /** Apply only: rows this run moved off `unknown`. */
  updated?: number;
}
export interface TrustBackfillReport {
  mode: 'dry_run' | 'apply';
  schema: 'trust_columns' | 'pre_trust';
  status: 'complete' | 'partial';
  tables: TrustBackfillTableReport[];
  rows: number;
  projected: TierCounts;
  /** Rows at agent_written or below (agent_written, unknown, external_untrusted): the CEO-25 review-burden gauge. */
  at_or_below_agent_written: number;
  at_or_below_agent_written_pct: number;
  unknown_pct: number;
  /** Signal families the schema could read. */
  signals: string[];
  resume_command?: string;
}

const zero = (): TierCounts => Object.fromEntries(TRUST_TIERS.map(tier => [tier, 0])) as TierCounts;
const pct = (n: number, d: number) => (d === 0 ? 0 : Math.round((n / d) * 10_000) / 100);
const quoted = (values: readonly string[]) => values.map(v => `'${v.replace(/'/g, "''")}'`).join(',');
const rank = (tier: TrustTier) => TRUST_TIER_RANK[tier];

type Columns = { has(table: string, column: string): boolean; table(table: string): boolean };

async function readColumns(engine: BrainEngine): Promise<Columns> {
  const rows = await engine.executeRaw<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
    [['pages', 'facts', 'takes', 'timeline_entries', 'sources', 'persistence_requests', 'derivation_inputs', 'page_projection_jobs', 'slug_aliases', 'slug_rename_history']]);
  const set = new Set(rows.map(r => `${r.table_name}.${r.column_name}`));
  const tables = new Set(rows.map(r => r.table_name));
  return { has: (table, column) => set.has(`${table}.${column}`), table: name => tables.has(name) };
}

/**
 * L1b contract: any tier change on a page, fenced fact, or take queues a deduplicated page-projection
 * rebuild in the same transaction so search chunks re-render their fence trust markers.
 */
async function queueChangedProjections(
  tx: BrainEngine,
  cols: Columns,
  rows: ReadonlyArray<{ proj_source_id: string | null; proj_slug: string | null }>,
): Promise<void> {
  if (!rows.length || !cols.table('page_projection_jobs')) return;
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row.proj_source_id || !row.proj_slug) continue;
    const key = `${row.proj_source_id}\u0000${row.proj_slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    await queuePageProjection(tx, row.proj_source_id, row.proj_slug, 'trust_tier_changed');
  }
}

const projectionSlugSql = (cols: Columns, table: TrustTable) => table === 'pages'
  ? 'x.slug'
  : table === 'facts'
    ? (cols.has('facts', 'source_markdown_slug') ? 'x.source_markdown_slug' : 'NULL::text')
    : table === 'takes' ? 'pg.slug' : 'NULL::text';

/**
 * A row classified by the deterministic backfill, a source claim, or a prior relower that no owner
 * decision (`trust confirm`) has settled since (#10178, #11106). Child rows (`facts`, `takes`,
 * `timeline_entries`) imported via `managed_sync_import` without an `owner_decision` are also
 * eligible to follow a lowered page (#11217); page selection semantics stay unchanged.
 */
const RELOWERABLE_PAGE_CHANNELS = "'trust_claim', 'trust_backfill', 'trust_relower'";
const RELOWERABLE_CHILD_CHANNELS = `${RELOWERABLE_PAGE_CHANNELS}, 'managed_sync_import'`;
const relowerableSql = (row: string) => `${row}.write_origin->>'channel' IN (${RELOWERABLE_PAGE_CHANNELS}) AND ${row}.write_origin->'owner_decision' IS NULL`;
const relowerableRowSql = (table: TrustTable, row: string) => table === 'pages'
  ? relowerableSql(row)
  : `${row}.write_origin->>'channel' IN (${RELOWERABLE_CHILD_CHANNELS}) AND ${row}.write_origin->'owner_decision' IS NULL`;

/** Translates the tier trigger's database refusal into the registered `trust_raise_refused` consent error (#11023). */
async function runTrustWrite<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (error) {
    const refused = trustRaiseRefusal(error);
    if (refused) throw refused;
    throw error;
  }
}

/** Builds the rank expressions for one schema shape. Every term yields a rank or NULL (no signal). */
function classifier(cols: Columns, assumeClaimed: readonly string[] = [], ceilings: LegacyCeilings = null, relower = false) {
  const signals = new Set<string>();
  /** The source aliased `s` is claimed (or projected as claimed): its rows with no lowering signal are operator_curated. */
  const claimed = (s: string) => {
    if (!cols.has('sources', 'config')) return null;
    signals.add('claimed_source');
    return assumeClaimed.length
      ? `(${claimedSourceSql(s)} OR (${s}.id IN (${quoted(assumeClaimed)}) AND ${notConnectorSourceSql(s)}))`
      : claimedSourceSql(s);
  };
  /** A claim lifts only legacy rows (claim-state.ts): `row` is the classified row's alias in `table`. */
  const claimTerm = (s: string, table: TrustTable, row: string) => {
    const c = claimed(s);
    return c ? `CASE WHEN ${c} AND ${legacyRowSql(table, row, ceilings)} THEN ${rank('operator_curated')} END` : null;
  };
  const connector = (sourceAlias: string) => {
    if (!cols.has('sources', 'config')) return null;
    signals.add('connector_source');
    return `CASE WHEN ${sourceAlias}.config->>'kind' IN (${quoted(CONNECTOR_SOURCE_KINDS)}) THEN ${rank('external_untrusted')} END`;
  };
  const requests = cols.has('persistence_requests', 'operation') && cols.has('persistence_requests', 'intent') && cols.has('persistence_requests', 'authority');
  const request = (r: string) => {
    if (!requests) return null;
    signals.add('write_request');
    const kind = `${r}.intent->>'kind'`;
    return `CASE WHEN ${r}.id IS NULL THEN NULL
      WHEN ${r}.operation <> 'capture' AND (${kind} LIKE 'connector\\_v2\\_%' OR ${kind} LIKE 'managed\\_connector\\_%') THEN ${rank('external_untrusted')}
      WHEN ${r}.authority->>'remote' = 'true' THEN ${rank('agent_written')}
      WHEN ${r}.operation <> 'capture' AND (${kind} LIKE 'managed\\_sync\\_%' OR ${kind} IN ('managed_file_import','canonical_reconcile','managed_file_repair')) THEN ${rank('operator_curated')}
      WHEN ${r}.operation <> 'capture' AND (${kind} LIKE 'managed\\_facts\\_%' OR ${kind} LIKE 'managed\\_atom\\_%' OR ${kind} LIKE 'managed\\_maintenance\\_%') THEN ${rank('agent_written')}
      WHEN ${r}.intent IS NOT NULL AND ${r}.operation = 'capture' THEN ${rank('agent_written')}
      WHEN ${r}.intent IS NOT NULL AND ${kind} IS NULL AND ${r}.operation IN ('put_page','capture','remember','edit_page','append_page','delete_page','restore_page',
        'revert_version','add_tag','remove_tag','add_timeline_entry','add_link','remove_link','takes_add','takes_update','takes_supersede','takes_resolve','takes_remove') THEN ${rank('agent_written')}
      END`;
  };
  const requestJoin = (table: string, column: string, alias: string, row: string) =>
    requests && cols.has(table, column) ? `LEFT JOIN persistence_requests ${alias} ON ${alias}.id = ${row}.${column}` : '';
  const least = (terms: string[]) => (terms.length ? `LEAST(${terms.join(', ')})` : 'NULL::int');
  const hasDerivationInputs = cols.has('derivation_inputs', 'derived_table') && cols.has('derivation_inputs', 'derived_id');
  const synthesizedByConcept = (p: string) =>
    `(CASE WHEN jsonb_typeof(${p}.frontmatter->'synthesized_by') = 'string' THEN ${edgeTrimSql(`${p}.frontmatter->>'synthesized_by'`)} END) LIKE '${SYNTHESIZE_CONCEPTS_PREFIX.replace(/_/g, '\\_')}%'`;
  const recordedDerivation = (p: string) =>
    `EXISTS (SELECT 1 FROM derivation_inputs di WHERE di.derived_table = 'pages' AND di.derived_id = ${p}.id::text)`;
  const pageTerms = (p: string, s: string, r: string): string[] => {
    const terms: string[] = [];
    const c = connector(s); if (c) terms.push(c);
    if (cols.has('pages', 'source_kind')) {
      signals.add('pages_source_kind');
      terms.push(`CASE WHEN ${p}.source_kind IN ('webhook','file-watcher','inbox-folder','cron-scheduler') THEN ${rank('external_untrusted')}
        WHEN ${p}.source_kind LIKE 'mcp:%' OR ${p}.source_kind IN ('put_page','capture-cli') THEN ${rank('agent_written')} END`);
    }
    if (cols.has('pages', 'frontmatter')) {
      signals.add('frontmatter_provenance');
      terms.push(`CASE WHEN ${p}.frontmatter ? 'transcript_import' OR ${p}.frontmatter->>'provenance' = 'auto-extracted'
        OR ${p}.frontmatter->>'dream_generated' = 'true'
        OR (CASE WHEN jsonb_typeof(${p}.frontmatter->'extracted_by') = 'string' THEN ${edgeTrimSql(`${p}.frontmatter->>'extracted_by'`)} END)
          LIKE '${EXTRACT_ATOMS_EXTRACTOR_PREFIX.replace(/_/g, '\\_')}%' THEN ${rank('agent_written')} END`);
      const originUnset = cols.has('pages', 'write_origin')
        ? `AND (${p}.write_origin IS NULL${relower ? ` OR ${relowerableSql(p)}` : ''})`
        : '';
      const notDerived = hasDerivationInputs ? `AND NOT ${recordedDerivation(p)}` : '';
      terms.push(`CASE WHEN ${synthesizedByConcept(p)} AND ${legacyRowSql('pages', p, ceilings)} ${originUnset} ${notDerived}
        THEN GREATEST(${rank('unknown')}, ${least([String(rank('agent_written')), ...frontmatterTrustCapsSql(`${p}.frontmatter`)])}) END`);
      if (cols.has('pages', 'trust_tier') && (cols.has('pages', 'write_origin') || hasDerivationInputs || ceilings)) {
        const recorded = [
          ...(cols.has('pages', 'write_origin') ? [`(${p}.write_origin IS NOT NULL${relower ? ` AND NOT (${relowerableSql(p)})` : ''})`] : []),
          ...(hasDerivationInputs ? [recordedDerivation(p)] : []),
          ...(ceilings ? [`NOT (${legacyRowSql('pages', p, ceilings)})`] : []),
        ].join(' OR ');
        terms.push(`CASE WHEN ${synthesizedByConcept(p)} AND ${p}.trust_tier = 'unknown' AND (${recorded}) THEN ${rank('unknown')} END`);
      }
    }
    if (cols.has('pages', 'revision_write_request_id')) { const q = request(r); if (q) terms.push(q); }
    return terms;
  };
  /**
   * #9284: a legacy Life Chronicle event is model-extracted from its depth page (`event.depth`, a live page in the
   * same source), so it ranks no higher than that page: its stored tier and frontmatter caps when classified, else
   * what the same statement classifies it as (its frontmatter caps and page signals: source kind, connector source,
   * write request), since an UPDATE reads the depth page as it was before. A missing depth page adds no cap (the
   * event's own agent_written cap still applies).
   */
  const chronicleDepthCap = (p: string, s: string) => {
    const d = 'chronicle_depth', dr = 'chronicle_depth_r';
    const depthCaps = least(frontmatterTrustCapsSql(`${d}.frontmatter`));
    const projected = least([...frontmatterTrustCapsSql(`${d}.frontmatter`), ...pageTerms(d, s, dr)]);
    const recorded = cols.has('pages', 'write_origin') ? `(${d}.trust_tier <> 'unknown' OR ${explicitlyLoweredOriginSql(d)}${relower ? ` OR ${d}.write_origin->>'channel' = 'managed_sync_import'` : ''})` : `${d}.trust_tier <> 'unknown'`;
    const storedCap = `LEAST(${trustRankSql(`${d}.trust_tier`)}, ${depthCaps})`;
    const classified = relower
      ? `CASE WHEN ${relowerableSql(d)} THEN LEAST(${storedCap}, COALESCE(${projected}, ${trustRankSql(`${d}.trust_tier`)})) ELSE ${storedCap} END`
      : storedCap;
    const depthSlug = `(${p}.frontmatter->'event'->>'depth')`;
    const primarySlug = cols.has('slug_aliases', 'canonical_slug')
      ? `COALESCE(CASE WHEN NOT EXISTS (SELECT 1 FROM pages ${d}_lo WHERE ${d}_lo.source_id = ${p}.source_id AND ${d}_lo.slug = ${depthSlug}) THEN (SELECT ${d}_ra.canonical_slug FROM slug_aliases ${d}_ra WHERE ${d}_ra.source_id = ${p}.source_id AND ${d}_ra.alias_slug = ${depthSlug} AND ${d}_ra.notes = 'rename') END, ${depthSlug})`
      : depthSlug;
    const movedMatch = cols.has('slug_rename_history', 'new_slug')
      ? ` OR EXISTS (SELECT 1 FROM slug_rename_history ${d}_mh WHERE ${d}_mh.source_id = ${p}.source_id AND ${d}_mh.old_slug = ${depthSlug} AND ${d}_mh.new_slug = ${d}.slug)`
      : '';
    const tierExpr = cols.has('pages', 'trust_tier') ? `CASE WHEN ${recorded} THEN ${classified} ELSE ${projected} END` : projected;
    return `CASE WHEN ${p}.type = 'event' AND jsonb_typeof(${p}.frontmatter->'captured_via') = 'string'
        AND ${edgeTrimSql(`${p}.frontmatter->>'captured_via'`)} = '${CHRONICLE_CAPTURED_VIA}'
        AND jsonb_typeof(${p}.frontmatter->'event') = 'object' AND jsonb_typeof(${p}.frontmatter->'event'->'depth') = 'string'
      THEN (SELECT MIN(${tierExpr})
        FROM pages ${d} ${requestJoin('pages', 'revision_write_request_id', dr, d)} WHERE ${d}.source_id = ${p}.source_id AND (${d}.slug = ${primarySlug}${movedMatch})${cols.has('pages', 'deleted_at') ? ` AND ${d}.deleted_at IS NULL` : ''}) END`;
  };
  /**
   * A page's rule: its signals, and on a claimed source operator_curated lowered by every frontmatter signal
   * an owner sync would apply (`frontmatterTrustCaps`), so a claim never lifts a captured, clipped, imported
   * or marked page above what it says it is, nor a Life Chronicle event above its depth page.
   */
  const pageRule = (p: string, s: string, r: string) => {
    const terms = pageTerms(p, s, r);
    const c = claimed(s);
    if (!c) return least(terms);
    const caps = cols.has('pages', 'frontmatter') ? [...frontmatterTrustCapsSql(`${p}.frontmatter`), chronicleDepthCap(p, s)] : [];
    return `CASE WHEN ${c} AND ${legacyRowSql('pages', p, ceilings)} THEN ${least([String(rank('operator_curated')), ...caps, ...terms])} ELSE ${least(terms)} END`;
  };
  const hasTrust = cols.has('pages', 'trust_tier');
  /**
   * The tier a row's page contributes: its stored tier when classified or explicitly lowered/settled at unknown
   * (`trust_tier <> 'unknown' OR explicitlyLoweredOriginSql`, capped at operator_curated because backfill/claim
   * never assigns user_confirmed, #11023), else the page's own signals. An unclassified `unknown` page falls
   * back to its signals in both backfill and relower so unclaimed sources and post-ceiling pages never oscillate
   * with `--relower`. In the relower pass a relowerable page contributes the tier it is about to be lowered to,
   * so preview and apply report the same child rows (#6533, #11106).
   */
  const pageTaint = (p: string, s: string, r: string) => {
    const rule = pageRule(p, s, r);
    const stored = trustRankSql(`${p}.trust_tier`);
    const classified = relower ? `CASE WHEN ${relowerableSql(p)} THEN LEAST(${stored}, COALESCE(${rule}, ${stored})) ELSE ${stored} END` : stored;
    const inherited = `LEAST(${rank('operator_curated')}, ${classified})`;
    if (!hasTrust) return rule;
    const recorded = cols.has('pages', 'write_origin') ? `(${p}.trust_tier <> 'unknown' OR ${explicitlyLoweredOriginSql(p)}${relower ? ` OR ${p}.write_origin->>'channel' = 'managed_sync_import'` : ''})` : `${p}.trust_tier <> 'unknown'`;
    return `CASE WHEN ${p}.id IS NULL THEN NULL WHEN ${recorded} THEN ${inherited} ELSE ${rule} END`;
  };
  const pageJoins = (p: string, s: string, r: string, on: string) =>
    `LEFT JOIN pages ${p} ON ${on} ${cols.has('sources', 'config') ? `LEFT JOIN sources ${s} ON ${s}.id = ${p}.source_id` : ''} ${requestJoin('pages', 'revision_write_request_id', r, p)}`;

  /** FROM clause and rule-rank expression per table; `x` is the row alias, `src` the expression naming its source. */
  const forTable = (table: TrustTable): { from: string; rule: string; src: string } => {
    if (table === 'pages') {
      return { from: `pages x ${cols.has('sources', 'config') ? 'LEFT JOIN sources s ON s.id = x.source_id' : ''} ${requestJoin('pages', 'revision_write_request_id', 'r', 'x')}`,
        rule: pageRule('x', 's', 'r'), src: 'x.source_id' };
    }
    if (table === 'facts') {
      const terms: string[] = [];
      const c = connector('s'); if (c) terms.push(c);
      const own = claimTerm('s', 'facts', 'x'); if (own) terms.push(own);
      if (cols.has('facts', 'source')) {
        signals.add('facts_source_lane');
        terms.push(`CASE WHEN x.source IN (${quoted(FACTS_BACKSTOP_SOURCES)}) OR x.source LIKE 'cli:extract-conversation-facts%' THEN ${rank('agent_written')} END`);
      }
      if (cols.has('facts', 'write_request_id')) { const q = request('r'); if (q) terms.push(q); }
      const fenced = cols.has('facts', 'source_markdown_slug');
      if (fenced) terms.push(pageTaint('pg', 'ps', 'pr'));
      return {
        from: `facts x ${cols.has('sources', 'config') ? 'LEFT JOIN sources s ON s.id = x.source_id' : ''} ${requestJoin('facts', 'write_request_id', 'r', 'x')}
          ${fenced ? pageJoins('pg', 'ps', 'pr', 'pg.source_id = x.source_id AND pg.slug = x.source_markdown_slug') : ''}`,
        rule: least(terms), src: 'x.source_id',
      };
    }
    const terms: string[] = [pageTaint('pg', 'ps', 'pr')];
    if (cols.has('sources', 'config')) terms.push(`CASE WHEN ps.config->>'kind' IN (${quoted(CONNECTOR_SOURCE_KINDS)}) THEN ${rank('external_untrusted')} END`);
    const own = claimTerm('ps', table, 'x'); if (own) terms.push(own);
    if (table === 'takes' && cols.has('takes', 'source')) {
      signals.add('takes_source');
      terms.push(`CASE WHEN x.source LIKE 'take\\_proposals#%' THEN ${rank('agent_written')} END`);
    }
    if (cols.has(table, 'write_request_id')) { const q = request('r'); if (q) terms.push(q); }
    // #10176: a Life Chronicle event's summary projected onto its depth page's timeline (`event_page_id`) is model-written
    // like the event itself, so on a claimed source it ranks no higher than agent_written and its event page (#9284).
    const c = table === 'timeline_entries' && cols.has(table, 'event_page_id') ? claimed('ps') : null;
    if (c) terms.push(`CASE WHEN ev.id IS NOT NULL AND ${c} THEN LEAST(${rank('agent_written')}, ${pageTaint('ev', 'evs', 'evr')}) END`);
    return { from: `${table} x ${pageJoins('pg', 'ps', 'pr', 'pg.id = x.page_id')} ${requestJoin(table, 'write_request_id', 'r', 'x')}
      ${c ? pageJoins('ev', 'evs', 'evr', 'ev.id = x.event_page_id') : ''}`,
      rule: least(terms), src: 'pg.source_id' };
  };
  return { forTable, signals, hasTrust, claimed };
}

async function readCursor(engine: BrainEngine, op = CHECKPOINT_OP, key = CHECKPOINT_KEY): Promise<Partial<Record<TrustTable, number>>> {
  const [row] = await engine.executeRaw<{ keys: unknown }>(
    'SELECT completed_keys AS keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, key]);
  const keys = typeof row?.keys === 'string' ? JSON.parse(row.keys) : row?.keys;
  return Array.isArray(keys) && keys[0] && typeof keys[0] === 'object' ? keys[0] as Partial<Record<TrustTable, number>> : {};
}
async function saveCursor(engine: BrainEngine, cursor: Partial<Record<TrustTable, number>>, op = CHECKPOINT_OP, key = CHECKPOINT_KEY): Promise<void> {
  await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ($1, $2, $3::text::jsonb)
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
  [op, key, JSON.stringify([cursor])]);
}

/** A claim lift's cursor key: one per set of sources, so lifting another set never skips its rows. */
const claimCursorKey = (sources: readonly string[]) => createHash('sha256').update([...sources].sort().join('\n')).digest('hex').slice(0, 16);

function summarize(mode: TrustBackfillReport['mode'], schema: TrustBackfillReport['schema'], tables: TrustBackfillTableReport[],
  signals: Set<string>, status: TrustBackfillReport['status']): TrustBackfillReport {
  const projected = zero();
  for (const t of tables) for (const tier of TRUST_TIERS) projected[tier] += t.projected[tier];
  const rows = tables.reduce((n, t) => n + t.rows, 0);
  const low = projected.agent_written + projected.unknown + projected.external_untrusted;
  return {
    mode, schema, status, tables, rows, projected,
    at_or_below_agent_written: low, at_or_below_agent_written_pct: pct(low, rows), unknown_pct: pct(projected.unknown, rows),
    signals: [...signals].sort(),
    ...(status === 'partial' ? { resume_command: TRUST_BACKFILL_COMMAND } : {}),
  };
}

/** The read-only projection: counts by table x tier, in keyset batches inside one READ ONLY transaction. */
async function dryRun(engine: BrainEngine, batch: number, opts: Pick<TrustBackfillOptions, 'sources' | 'assumeClaimed'> = {}): Promise<TrustBackfillReport> {
  return engine.transaction(async tx => {
    await tx.executeRaw('SET TRANSACTION READ ONLY');
    const cols = await readColumns(tx);
    const ceilings = cols.has('sources', 'config') ? await readLegacyCeilings(tx).catch(() => null) : null;
    const { forTable, signals, hasTrust } = classifier(cols, opts.assumeClaimed, ceilings);
    const tables: TrustBackfillTableReport[] = [];
    for (const table of BACKFILL_ORDER) {
      if (!cols.table(table)) continue;
      const { from, rule, src } = forTable(table);
      const only = opts.sources ? ` AND ${src} IN (${quoted(opts.sources)})` : '';
      const ruleTier = trustTierFromRankSql(rule);
      const unclassified = cols.has(table, 'write_origin') ? `(x.trust_tier = 'unknown' AND ${unclassifiedUnknownOriginSql('x')})` : "x.trust_tier = 'unknown'";
      const report: TrustBackfillTableReport = { table, rows: 0, ...(hasTrust ? { current: zero() } : {}), projected: zero() };
      for (let after = 0; ;) {
        const rows = await tx.executeRaw<{ last: number | string; n: number | string; current: string | null; tier: string }>(
          `SELECT max(id) AS last, count(*) AS n, current, tier FROM (
             SELECT x.id, ${hasTrust ? 'x.trust_tier' : 'NULL::text'} AS current,
                    ${hasTrust ? `CASE WHEN ${unclassified} THEN ${ruleTier} ELSE x.trust_tier END` : ruleTier} AS tier
               FROM ${from} WHERE x.id > $1${only} ORDER BY x.id LIMIT $2) b
           GROUP BY current, tier`, [after, batch]);
        if (rows.length === 0) break;
        for (const row of rows) {
          const n = Number(row.n);
          report.rows += n;
          report.projected[isTrustTier(row.tier) ? row.tier : 'unknown'] += n;
          if (report.current && isTrustTier(row.current)) report.current[row.current] += n;
          after = Math.max(after, Number(row.last));
        }
      }
      tables.push(report);
    }
    return summarize('dry_run', hasTrust ? 'trust_columns' : 'pre_trust', tables, signals, 'complete');
  });
}

export async function runTrustBackfill(engine: BrainEngine, opts: TrustBackfillOptions = {}): Promise<TrustBackfillReport> {
  const batch = opts.batchSize ?? DEFAULT_BATCH;
  if (opts.dryRun) return dryRun(engine, batch, opts);
  if (opts.sources && opts.sources.length === 0) return summarize('apply', 'trust_columns', [], new Set(), 'complete');
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const cols = await readColumns(engine);
  if (!cols.has('pages', 'trust_tier')) {
    throw opError('migrations_pending', 'This brain has no trust_tier columns yet, so there is nothing to backfill.',
      'Apply the pending schema migrations on the brain host, then run the backfill. gbrain trust backfill --dry-run previews it without them.', {
        fix: { argv: ['gbrain', 'apply-migrations', '--yes'], consent: [], actor: 'agent', requires_exclusive: true,
          why: 'Applies the pending schema migrations, including the trust tier columns.', verify: { argv: ['gbrain', 'doctor', '--json'] } },
      });
  }
  const { forTable, signals } = classifier(cols, [], await readLegacyCeilings(engine).catch(() => null));
  const managedBrain = await readManagedMode(engine);
  const attribution = await maintenanceAttribution(engine);
  const scoped = opts.sources !== undefined;
  const op = scoped ? CLAIM_CHECKPOINT_OP : CHECKPOINT_OP;
  const key = scoped ? claimCursorKey(opts.sources!) : CHECKPOINT_KEY;
  const origin = JSON.stringify({ channel: scoped ? 'trust_claim' : 'trust_backfill' });
  const cursor = opts.resume || scoped ? await readCursor(engine, op, key) : {};
  const tables: TrustBackfillTableReport[] = [];
  for (const table of BACKFILL_ORDER) {
    const { from, rule, src } = forTable(table);
    const hasOrigin = cols.has(table, 'write_origin');
    const originEligible = (alias: string) => (hasOrigin ? ` AND ${unclassifiedUnknownOriginSql(alias)}` : '');
    let updated = 0;
    for (let after = cursor[table] ?? 0; ;) {
      const ids = (await engine.executeRaw<{ id: number | string }>(scoped
        ? `SELECT x.id FROM ${from} WHERE x.id > $1 AND x.trust_tier = 'unknown'${originEligible('x')} AND ${src} = ANY($3::text[]) ORDER BY x.id LIMIT $2`
        : `SELECT x.id FROM ${table} x WHERE x.id > $1 AND x.trust_tier = 'unknown'${originEligible('x')} ORDER BY x.id LIMIT $2`, scoped ? [after, batch, [...opts.sources!]] : [after, batch])).map(r => Number(r.id));
      if (ids.length === 0) break;
      const sources = (await engine.executeRaw<{ source_id: string | null }>(
        `SELECT DISTINCT ${src} AS source_id FROM ${from} WHERE x.id = ANY($1::bigint[])`, [ids])).map(r => r.source_id).filter((s): s is string => !!s);
      const publications: string[] = [];
      // W1 #6783 §6.4: each batch's changed subjects are recorded as one summary trust.retiered per stream plus a manifest row each.
      const projSlug = projectionSlugSql(cols, table);
      const apply = (tx: BrainEngine) => withTrustBackfill(tx, async () => {
        const changed = await tx.executeRaw<{ id: number; tier: string; proj_source_id: string | null; proj_slug: string | null }>(
          `WITH b AS (SELECT x.id, ${trustTierFromRankSql(rule)} AS tier, ${src} AS proj_source_id, ${projSlug} AS proj_slug FROM ${from} WHERE x.id = ANY($1::bigint[]))
           UPDATE ${table} t SET trust_tier = b.tier, write_origin = COALESCE(t.write_origin, $2::text::jsonb)
             FROM b WHERE t.id = b.id AND t.trust_tier = 'unknown'${originEligible('t')} AND b.tier <> 'unknown' RETURNING t.id, b.tier, b.proj_source_id, b.proj_slug`, [ids, origin]);
        await queueChangedProjections(tx, cols, changed);
        const publication = await appendBulkRetier(tx, changed.map(r => ({ table, id: Number(r.id), from: 'unknown', to: r.tier })), scoped ? 'trust_claim' : 'trust_backfill');
        if (publication) publications.push(publication);
        return changed.length;
      });
      updated += await runTrustWrite(() => engine.transaction(tx => managedBrain && sources.length
        ? withCoordinatedWrite(tx, sources, () => apply(tx), attribution)
        : apply(tx)));
      if (publications.length) await markBeliefCommits(engine, publications).catch(() => undefined);
      after = ids[ids.length - 1]!;
      cursor[table] = after;
      await saveCursor(engine, cursor, op, key);
      log(`[trust ${scoped ? 'claim' : 'backfill'}] ${table}: ${updated} row(s) classified, through id ${after}`);
    }
    tables.push({ table, rows: 0, projected: zero(), updated });
  }
  await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, key]);
  if (scoped) return summarize('apply', 'trust_columns', tables, signals, 'complete');
  await engine.setConfig(TRUST_BACKFILL_COMPLETED_KEY, new Date().toISOString());
  const counts = await readTrustTierCounts(engine);
  for (const t of tables) {
    const c = counts.find(row => row.table === t.table);
    if (c) { t.rows = c.rows; t.projected = c.counts; t.current = c.counts; }
  }
  return summarize('apply', 'trust_columns', tables, signals, 'complete');
}

export const TRUST_RELOWER_COMMAND = ['gbrain', 'trust', 'claim-sources', '--relower'] as const;

export interface TrustRelowerReport {
  mode: 'dry_run' | 'apply';
  /** Rows the claim lifted that their own signals now place lower, per table and target tier. */
  tables: Array<{ table: TrustTable; rows: number; to: TierCounts }>;
  rows: number;
  /** Up to 20 affected pages, for the preview. */
  sample: Array<{ source_id: string; slug: string; from: TrustTier; to: TrustTier }>;
  /** Sources holding at least one of those rows. */
  sources: string[];
}

/**
 * #6533 / #11106 repair, lower only: rows classified by a claim, deterministic backfill, or earlier relower
 * (`write_origin.channel` in `trust_claim`, `trust_backfill`, `trust_relower`, with no `owner_decision`) whose
 * own page rule or parent page now ranks below their stored tier are lowered to that rule, pages first so
 * facts, takes and timeline rows on a lowered page follow it. Each lowered row's `write_origin.channel`
 * becomes `trust_relower` at the new tier, so an immediate rerun finds nothing while a later further lowering
 * of the page still lowers it unless an owner decision settled it. Nothing is ever raised, and rows a person
 * or a later owner/sync write classified are not touched. The dry run is read-only and reports the same rows
 * the apply lowers. #9284: named `sources` also cover a non-connector source whose claim `sources set-trust`
 * ended, classified as if still claimed, so the rows that claim or backfill lifted can still be lowered;
 * without `sources` only claimed sources are considered.
 */
interface RelowerHit {
  table: TrustTable;
  id: number;
  source_id: string;
  slug: string | null;
  from: TrustTier;
  to: TrustTier;
}

const MAX_RELOWER_PROPAGATION_PASSES = 8;
/** Matches TIERED in trust/propagation.ts so preview walks each derivation depth in the same table order as apply. */
const PROPAGATION_ORDER: readonly TrustTable[] = ['facts', 'takes', 'pages', 'timeline_entries'];
const tierForRank = (r: number): TrustTier => TRUST_TIERS.find(t => rank(t) === r) ?? 'unknown';
const numericIdSql = (col: string) => `(CASE WHEN ${col} ~ '^[0-9]+$' THEN ${col}::bigint END)`;
const sourceOfTableSql = (table: TrustTable) => table === 'facts' || table === 'pages' ? 'x.source_id' : '(SELECT p.source_id FROM pages p WHERE p.id = x.page_id)';

function recordRelowerHit(hits: Map<string, RelowerHit>, hit: RelowerHit): void {
  const key = `${hit.table}:${hit.id}`;
  const existing = hits.get(key);
  if (existing) existing.to = hit.to;
  else hits.set(key, { ...hit });
}

function buildRelowerReport(mode: TrustRelowerReport['mode'], eligibleTables: readonly TrustTable[], hits: Map<string, RelowerHit>): TrustRelowerReport {
  const report: TrustRelowerReport = { mode, tables: [], rows: 0, sample: [], sources: [] };
  const affected = new Set<string>();
  for (const table of eligibleTables) {
    const tableHits = [...hits.values()].filter(h => h.table === table).sort((a, b) => a.id - b.id);
    const to = zero();
    for (const hit of tableHits) {
      to[hit.to]++;
      affected.add(hit.source_id);
      if (hit.slug !== null && report.sample.length < 20) {
        report.sample.push({ source_id: hit.source_id, slug: hit.slug, from: hit.from, to: hit.to });
      }
    }
    report.tables.push({ table, rows: tableHits.length, to });
    report.rows += tableHits.length;
  }
  report.sources = [...affected].sort();
  return report;
}

/**
 * Read-only mirror of `propagateTierLowering` used by `relowerClaimedRows({ dryRun: true })`:
 * computes which derived pages would be lowered by `derivation_inputs` propagation without writing.
 */
async function previewPropagatedLoweredPages(
  engine: BrainEngine,
  frontier: ReadonlyArray<{ table: TrustTable; id: number }>,
  overrides: Map<string, TrustTier>,
  claimedSet: ReadonlySet<string>,
  managedBrain: boolean,
): Promise<Map<number, number>> {
  const loweredPages = new Map<number, number>();
  if (!frontier.length) return loweredPages;
  const { rows } = await derivedRowsFrom(engine, frontier);
  if (!rows.length) return loweredPages;
  for (const depth of [...new Set(rows.map(r => r.depth))].sort((a, b) => a - b)) {
    for (const table of PROPAGATION_ORDER) {
      const ids = rows.filter(r => r.depth === depth && r.table === table).map(r => r.id);
      if (!ids.length) continue;
      const joined = await engine.executeRaw<{
        id: number | string; source_id: string | null; trust_tier: string;
        input_table: string; input_id: string; input_tier: string | null;
      }>(
        `SELECT x.id, ${sourceOfTableSql(table)} AS source_id, x.trust_tier,
            di.input_table, di.input_id, COALESCE(f.trust_tier, k.trust_tier, p.trust_tier, t.trust_tier) AS input_tier
          FROM derivation_inputs di
          JOIN ${table} x ON x.id = ${numericIdSql('di.derived_id')}
          LEFT JOIN facts f ON di.input_table = 'facts' AND f.id = ${numericIdSql('di.input_id')}
          LEFT JOIN takes k ON di.input_table = 'takes' AND k.id = ${numericIdSql('di.input_id')}
          LEFT JOIN pages p ON di.input_table = 'pages' AND p.id = ${numericIdSql('di.input_id')}
          LEFT JOIN timeline_entries t ON di.input_table = 'timeline_entries' AND t.id = ${numericIdSql('di.input_id')}
          WHERE di.derived_table = $1 AND di.derived_id = ANY($2::text[])`, [table, ids]);
      const byTarget = new Map<number, { source_id: string | null; trust_tier: string; inputs: Array<{ table: string; id: string; tier: string | null }> }>();
      for (const row of joined) {
        const idNum = Number(row.id);
        let entry = byTarget.get(idNum);
        if (!entry) {
          entry = { source_id: row.source_id, trust_tier: row.trust_tier, inputs: [] };
          byTarget.set(idNum, entry);
        }
        entry.inputs.push({ table: row.input_table, id: row.input_id, tier: row.input_tier });
      }
      for (const [idNum, target] of byTarget) {
        if (managedBrain && (target.source_id === null || !claimedSet.has(target.source_id))) continue;
        const key = `${table}:${idNum}`;
        const currentTier: TrustTier = overrides.get(key) ?? (isTrustTier(target.trust_tier) ? target.trust_tier : 'unknown');
        let minRank = Infinity;
        for (const inp of target.inputs) {
          const override = overrides.get(`${inp.table}:${inp.id}`);
          const tier = override ?? (inp.tier && isTrustTier(inp.tier) ? inp.tier : null);
          if (tier) minRank = Math.min(minRank, rank(tier));
        }
        if (Number.isFinite(minRank) && minRank < rank(currentTier)) {
          overrides.set(key, tierForRank(minRank));
          if (table === 'pages') loweredPages.set(idNum, minRank);
        }
      }
    }
  }
  return loweredPages;
}

export async function relowerClaimedRows(engine: BrainEngine, opts: { dryRun?: boolean; sources?: readonly string[] } = {}): Promise<TrustRelowerReport> {
  const cols = await readColumns(engine);
  const mode: TrustRelowerReport['mode'] = opts.dryRun ? 'dry_run' : 'apply';
  if (!cols.has('pages', 'trust_tier') || !cols.has('pages', 'write_origin') || !cols.has('sources', 'config')) return { mode, tables: [], rows: 0, sample: [], sources: [] };
  const targets = await engine.executeRaw<{ id: string; claimed: boolean }>(
    opts.sources
      ? `SELECT s.id, ${claimedSourceSql('s')} AS claimed FROM sources s WHERE s.id = ANY($1::text[]) AND ${notConnectorSourceSql('s')} ORDER BY s.id`
      : `SELECT s.id, true AS claimed FROM sources s WHERE ${claimedSourceSql('s')} ORDER BY s.id`,
    opts.sources ? [[...opts.sources]] : []);
  const claimed = targets.map(r => r.id);
  const ended = targets.filter(r => !r.claimed).map(r => r.id);
  if (claimed.length === 0) return { mode, tables: [], rows: 0, sample: [], sources: [] };
  const ceilings = await readLegacyCeilings(engine).catch(() => null);
  const { forTable, claimed: claimedExpr } = classifier(cols, ended, ceilings, true);
  const eligibleTables = BACKFILL_ORDER.filter(table => cols.table(table) && cols.has(table, 'write_origin'));
  const candidatesSql = (table: TrustTable) => {
    const { from, rule, src } = forTable(table);
    return `SELECT x.id, ${src} AS source_id, ${table === 'pages' ? 'x.slug' : 'NULL::text'} AS slug, ${projectionSlugSql(cols, table)} AS proj_slug,
        x.trust_tier AS from_tier, ${trustTierFromRankSql(rule)} AS to_tier
      FROM ${from}
     WHERE ${relowerableRowSql(table, 'x')} AND ${src} = ANY($1::text[])
       AND (${rule}) IS NOT NULL AND (${rule}) < ${trustRankSql('x.trust_tier')}`;
  };

  // Pass-0 read-only scan (and dry-run derived-page propagation closure): avoids opening a write
  // transaction on no-op runs and keeps dry-run preview in lockstep with apply.
  const previewHits = new Map<string, RelowerHit>();
  const overrides = new Map<string, TrustTier>();
  let frontier: Array<{ table: TrustTable; id: number }> = [];
  const loweredPages = new Map<number, number>();
  let managedBrain: boolean | null = null;
  const claimedSet = new Set(claimed);
  const hasChronicle = cols.has('pages', 'frontmatter') && cols.has('pages', 'type');
  for (let pass = 0; pass < MAX_RELOWER_PROPAGATION_PASSES; pass++) {
    const nextFrontier: Array<{ table: TrustTable; id: number }> = [];
    const passDirectPages = new Map<number, number>();
    for (const table of eligibleTables) {
      if (pass > 0 && table === 'facts' && !cols.has('facts', 'source_markdown_slug')) continue;
      if (pass > 0 && table === 'pages' && !hasChronicle) continue;
      let query: string;
      let params: unknown[];
      if (pass === 0) {
        query = `${candidatesSql(table)} ORDER BY x.id`;
        params = [claimed];
      } else if (table === 'pages') {
        const { from, rule, src } = forTable('pages');
        const depthClaim = claimedExpr('s');
        const depthCap = depthClaim
          ? `CASE WHEN ${depthClaim} AND ${legacyRowSql('pages', 'x', ceilings)} AND x.type = 'event'
              AND jsonb_typeof(x.frontmatter->'captured_via') = 'string' AND ${edgeTrimSql("x.frontmatter->>'captured_via'")} = '${CHRONICLE_CAPTURED_VIA}'
              AND jsonb_typeof(x.frontmatter->'event') = 'object' AND jsonb_typeof(x.frontmatter->'event'->'depth') = 'string'
              AND lp.page_rank IS NOT NULL THEN LEAST(${rank('agent_written')}, lp.page_rank) END`
          : 'NULL::int';
        const effRule = `LEAST(${rule}, ${depthCap})`;
        const relDepth = `(x.frontmatter->'event'->>'depth')`;
        const relPrimary = cols.has('slug_aliases', 'canonical_slug')
          ? `COALESCE(CASE WHEN NOT EXISTS (SELECT 1 FROM pages lp_lo WHERE lp_lo.source_id = x.source_id AND lp_lo.slug = ${relDepth}) THEN (SELECT lp_ra.canonical_slug FROM slug_aliases lp_ra WHERE lp_ra.source_id = x.source_id AND lp_ra.alias_slug = ${relDepth} AND lp_ra.notes = 'rename') END, ${relDepth})`
          : relDepth;
        const relMoved = cols.has('slug_rename_history', 'new_slug')
          ? ` OR EXISTS (SELECT 1 FROM slug_rename_history lp_mh WHERE lp_mh.source_id = x.source_id AND lp_mh.old_slug = ${relDepth} AND lp_mh.new_slug = lp_page.slug)`
          : '';
        query = `SELECT x.id, ${src} AS source_id, x.slug, x.trust_tier AS from_tier, ${trustTierFromRankSql(effRule)} AS to_tier
          FROM ${from}
          CROSS JOIN LATERAL (
            SELECT MIN(lp_row.page_rank) AS page_rank
              FROM pages lp_page
              JOIN jsonb_to_recordset($2::text::jsonb) AS lp_row(page_id bigint, page_rank int) ON lp_row.page_id = lp_page.id
             WHERE lp_page.source_id = x.source_id AND (lp_page.slug = ${relPrimary}${relMoved})${cols.has('pages', 'deleted_at') ? ' AND lp_page.deleted_at IS NULL' : ''}
          ) lp
         WHERE lp.page_rank IS NOT NULL AND ${relowerableSql('x')} AND ${src} = ANY($1::text[]) AND (${effRule}) IS NOT NULL
         ORDER BY x.id`;
        params = [claimed, JSON.stringify([...loweredPages.entries()].map(([page_id, page_rank]) => ({ page_id, page_rank })))];
      } else {
        const { from, rule, src } = forTable(table);
        const evClaim = table === 'timeline_entries' && cols.has(table, 'event_page_id') ? claimedExpr('ps') : null;
        const pgCap = `CASE WHEN lp.page_rank IS NOT NULL THEN LEAST(${rank('operator_curated')}, lp.page_rank) END`;
        const evCap = evClaim ? `CASE WHEN ev_lp.page_rank IS NOT NULL AND (${evClaim}) THEN LEAST(${rank('agent_written')}, ev_lp.page_rank) END` : null;
        const effRule = `LEAST(${rule}, ${pgCap}${evCap ? `, ${evCap}` : ''})`;
        query = `SELECT x.id, ${src} AS source_id, NULL::text AS slug, x.trust_tier AS from_tier, ${trustTierFromRankSql(effRule)} AS to_tier
          FROM ${from}
          LEFT JOIN jsonb_to_recordset($2::text::jsonb) AS lp(page_id bigint, page_rank int) ON lp.page_id = pg.id
          ${evCap ? 'LEFT JOIN jsonb_to_recordset($2::text::jsonb) AS ev_lp(page_id bigint, page_rank int) ON ev_lp.page_id = ev.id' : ''}
         WHERE ${relowerableRowSql(table, 'x')} AND ${src} = ANY($1::text[])
           AND (lp.page_id IS NOT NULL${evCap ? ' OR ev_lp.page_id IS NOT NULL' : ''})
           AND (${effRule}) IS NOT NULL
         ORDER BY x.id`;
        params = [claimed, JSON.stringify([...loweredPages.entries()].map(([page_id, page_rank]) => ({ page_id, page_rank })))];
      }
      const rows = await engine.executeRaw<{ id: number | string; source_id: string; slug: string | null; from_tier: string; to_tier: string }>(query, params);
      for (const row of rows) {
        const id = Number(row.id);
        const key = `${table}:${id}`;
        const storedFrom: TrustTier = isTrustTier(row.from_tier) ? row.from_tier : 'unknown';
        const currentTier = overrides.get(key) ?? storedFrom;
        const to: TrustTier = isTrustTier(row.to_tier) ? row.to_tier : 'unknown';
        if (pass > 0 && rank(to) >= rank(currentTier)) continue;
        recordRelowerHit(previewHits, { table, id, source_id: row.source_id, slug: row.slug, from: storedFrom, to });
        overrides.set(key, to);
        if (table === 'pages') {
          loweredPages.set(id, rank(to));
          passDirectPages.set(id, rank(to));
        }
        nextFrontier.push({ table, id });
      }
    }
    frontier = nextFrontier;
    if (!opts.dryRun || !frontier.length || pass === MAX_RELOWER_PROPAGATION_PASSES - 1) break;
    const nextLowered = new Map<number, number>();
    if (cols.table('derivation_inputs')) {
      if (managedBrain === null) managedBrain = await readManagedMode(engine);
      for (const [pageId, pageRank] of await previewPropagatedLoweredPages(engine, frontier, overrides, claimedSet, managedBrain)) {
        nextLowered.set(pageId, pageRank);
      }
    }
    if (hasChronicle) {
      for (const [pageId, pageRank] of passDirectPages) {
        const prev = nextLowered.get(pageId);
        nextLowered.set(pageId, prev === undefined ? pageRank : Math.min(prev, pageRank));
      }
    }
    if (nextLowered.size === 0) break;
    loweredPages.clear();
    for (const [pageId, pageRank] of nextLowered) loweredPages.set(pageId, pageRank);
  }
  if (opts.dryRun || previewHits.size === 0) return buildRelowerReport(mode, eligibleTables, previewHits);

  // Apply runs all direct lowerings, derived-tier propagation (W1 #6783 §12 (b)), and any follow-up
  // scans on propagation-lowered pages (including Life Chronicle events whose depth page fell) atomically
  // in one transaction, building the report strictly from UPDATE ... RETURNING rows.
  managedBrain = await readManagedMode(engine);
  const attribution = await maintenanceAttribution(engine);
  const origin = JSON.stringify({ channel: 'trust_relower' });
  const appliedHits = new Map<string, RelowerHit>();
  const publications: string[] = [];
  const apply = async (tx: BrainEngine) => {
    for (let pass = 0; pass < MAX_RELOWER_PROPAGATION_PASSES; pass++) {
      const passLowered: Array<{ table: TrustTable; id: number }> = [];
      for (const table of eligibleTables) {
        if (pass > 0 && table === 'facts' && !cols.has('facts', 'source_markdown_slug')) continue;
        if (pass > 0 && table === 'pages' && !hasChronicle) continue;
        const changed = await withTrustBackfill(tx, () => tx.executeRaw<{ id: number | string; source_id: string; slug: string | null; proj_slug: string | null; from_tier: string; to_tier: string }>(
          `WITH b AS (${candidatesSql(table)})
           UPDATE ${table} t SET trust_tier = b.to_tier, write_origin = COALESCE(t.write_origin, '{}'::jsonb) || $2::text::jsonb FROM b
            WHERE t.id = b.id AND ${relowerableRowSql(table, 't')} AND t.trust_tier = b.from_tier
           RETURNING t.id, b.source_id, b.slug, b.proj_slug, b.from_tier, b.to_tier`, [claimed, origin]));
        if (!changed.length) continue;
        for (const row of changed) {
          const id = Number(row.id);
          const from: TrustTier = isTrustTier(row.from_tier) ? row.from_tier : 'unknown';
          const to: TrustTier = isTrustTier(row.to_tier) ? row.to_tier : 'unknown';
          recordRelowerHit(appliedHits, { table, id, source_id: row.source_id, slug: row.slug, from, to });
          passLowered.push({ table, id });
        }
        await queueChangedProjections(tx, cols, changed.map(r => ({ proj_source_id: r.source_id, proj_slug: r.proj_slug })));
        const publication = await appendBulkRetier(tx, changed.map(r => ({ table, id: Number(r.id), from: r.from_tier, to: r.to_tier })), 'trust_relower');
        if (publication) publications.push(publication);
      }
      if (!passLowered.length) break;
      const propagated = await propagateTierLowering(tx, passLowered);
      const anotherPageScan = propagated.some(r => r.table === 'pages') || (hasChronicle && passLowered.some(r => r.table === 'pages'));
      if (!anotherPageScan || pass === MAX_RELOWER_PROPAGATION_PASSES - 1) break;
    }
  };
  await runTrustWrite(() => engine.transaction(tx => managedBrain ? withCoordinatedWrite(tx, claimed, () => apply(tx), attribution) : apply(tx)));
  if (publications.length) await markBeliefCommits(engine, publications).catch(() => undefined);
  return buildRelowerReport('apply', eligibleTables, appliedHits);
}

/** Doctor: the stored backfill state (an interrupted run's cursor, and when a complete run finished). */
export async function readTrustBackfillState(engine: BrainEngine): Promise<{ interrupted: boolean; completedAt: string | null }> {
  const [row] = await engine.executeRaw<{ n: number | string }>(
    'SELECT count(*) AS n FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [CHECKPOINT_OP, CHECKPOINT_KEY]);
  return { interrupted: Number(row?.n ?? 0) > 0, completedAt: await engine.getConfig(TRUST_BACKFILL_COMPLETED_KEY) };
}

export interface TrustTierTableCounts { table: TrustTable; rows: number; counts: TierCounts }

/** Stored tier counts per table (doctor `trust_tiers`). Throws on a brain without the columns. */
export async function readTrustTierCounts(engine: BrainEngine): Promise<TrustTierTableCounts[]> {
  const out: TrustTierTableCounts[] = [];
  for (const table of BACKFILL_ORDER) {
    const rows = await engine.executeRaw<{ tier: string; n: number | string }>(`SELECT trust_tier AS tier, count(*) AS n FROM ${table} GROUP BY trust_tier`);
    const counts = zero();
    for (const row of rows) counts[isTrustTier(row.tier) ? row.tier : 'unknown'] += Number(row.n);
    out.push({ table, rows: rows.reduce((n, r) => n + Number(r.n), 0), counts });
  }
  return out;
}
