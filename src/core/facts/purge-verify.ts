/**
 * Purge receipts and verification (#5575 C4, CEO-22, ENG-12, DX-12).
 *
 * One adapter per inventory store, each with an explicit scope, a row bound
 * and a statement deadline. A swept store whose probe still finds the claim is
 * `incomplete`; a probe stopped by its deadline or bound is `unverified`;
 * claim text that survives outside a fence (page prose, a version's prose) is
 * `out_of_scope: source_prose`; rows purge hid are `retained_inactive`, never
 * counted as a zero residual. The vector probe lists same-model neighbours as
 * paraphrase candidates and is never a gate.
 *
 * The receipt lists residuals first and says "removed from live stores"; it
 * never claims erasure. Verification needs the claim text, which exists only
 * in memory during the purge call; `--status` reports completion from the
 * stored receipt, the effects and a fingerprint probe.
 */

import { setAsideClaimsSql, keptClaimsSql } from '../persistence/kept-claims.ts';
import { SET_ASIDE, SET_ASIDE_OF_ERASED_SQL, setAsideAccess } from '../set-aside.ts';
import { KEPT_FROM_PAGES_SQL, keptFromPagesParams } from '../persistence/kept-pages.ts';
import { spawn } from '../spawn.ts';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { getCode } from '../retry-matcher.ts';
import { CLAIM_FORMS_BATCH, claimTextForms, escapeFenceCell } from '../fence-shared.ts';
import { gbrainPath } from '../config.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { DELETION_INVENTORY, DELETION_INVENTORY_BY_TABLE, OUT_OF_REACH_RESIDUALS, type InventoryEntry } from '../deletion-inventory.ts';
import type { PurgePlan, PurgeTarget } from './purge.ts';
import { hasAmbiguousWithdrawalFence, withdrawalFenceBlocks, withdrawalMatchBatches } from './withdrawal-overlay.ts';
import { parseRowCells, stripStrikethrough } from '../fence-shared.ts';
import { getWorktreeBinding } from '../persistence/ownership.ts';
import { hostIdFor } from '../persistence/identity.ts';
import { slugPathFile } from '../persistence/unbound-pages.ts';
import { scannerSlugRootMode } from '../write-through.ts';
import { resolveSourceLocalFilePath } from '../markdown.ts';
import { SKIPPED_TARGET_LIMIT } from '../persistence/effect-model.ts';
import { parseTakesFence } from '../takes-fence.ts';
import { gitChildEnv, literalPathspecs } from '../git-env.ts';
import { segmentedBodyContains } from '../page-body/segment-rewrite.ts';
import { derivationAfterSql, derivationBatchRows, derivationNeedles, derivationPurgeState, recordDerivationStatement,
  type DerivationKey, type DerivationPendingReason, type DerivationStallReason, type DerivationSweepState } from '../page-body/segment-derive.ts';
import { faultPoint } from '../persistence/fault-points.ts';
import { derivationClaimCandidateSql, derivationHoldsClaimSql, derivationSweepScopeSql, stagingNeedsTextSql } from '../page-body/schema.ts';
import { claimForms, quotes, type LedgerPurgeReport } from '../belief/purge.ts';
import { CARRYING_FIELDS } from '../belief/keys.ts';
import { relationExists } from '../persistence/rebuildable-cache.ts';
import { canonicalChangeReason } from '../persistence/change-reason.ts';
import { outcomeMarkerSql } from './audit-sources.ts';
import { carriesClaimSql } from './claim-match-sql.ts';
import { NAMED_ROW_PROBES, purgeProbeSelect, type PurgeProbe } from './purge-plan-statements.ts';
import { holdResidueOfDeletedPageSql } from '../write-gate-binding.ts';
import { checkChunkFtsReadability } from '../postgres-engine/chunk-fts-readiness.ts';
import type { HeldDerivedPage, HeldDerivedPagesNotice } from '../engine-sql/derived-purge-filter.ts';
import { readClaimFingerprint, type SeparateFact } from '../engine-sql/purge-places.ts';
import { anyClaimHasFingerprint, hasQueuedPurgeWork, listFilesInUse, listPurgedFactHashes, listPurgeFilePages, readQueuedPurgeWork } from '../engine-sql/facts-purge.ts';
import { readFolderCopies, type FolderCopies, type PageFile } from './folder-copies.ts';
import { sourcePageFolder } from '../page-folder.ts';
import { claimOwnerKind } from '../persistence/claim-phase.ts';
import { persistenceConsumerConfig } from '../persistence/service.ts';
import { CONSUMER_LIVE_MS, RESIDENT_CONSUMER_KINDS } from '../persistence/consumer-heartbeat.ts';
import { PENDING_WRITE_EXIT_CODE, PURGE_UNPROVEN_EXIT_CODE } from '../exit-codes.ts';
import { describePlaces, readPurgeCheck, savePurgeCheck, SEARCH_DID_NOT_FINISH, searchPurgePlaces, shownName, unchecked, withKept, type PlaceSearch, type PurgePlace } from './purge-places.ts';
import { keptAnywhereSql } from '../persistence/moved-on.ts';
import { describeKeptFiles, removeCommand, type KeptFiles, type SortedFiles } from '../persistence/stored-files.ts';

function isPostgresEngine(engine: BrainEngine): boolean {
  const kind = engine.kind;
  switch (kind) {
    case 'postgres':
      return true;
    case 'pglite':
      return false;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

export type StoreCount = Record<string, number>;
export type StoreStatus = 'deleted' | 'would_remove' | 'retained_inactive' | 'unverified' | 'out_of_reach' | 'out_of_scope' | 'not_present' | 'incomplete';
export interface StoreReport { store: string; status: StoreStatus; removed?: number; remaining?: number; reason?: string; detail?: string; items?: unknown[]; probe?: string }
export type PurgeCompletion = 'committed' | 'complete' | 'incomplete';
/**
 * `temporary`: something was interrupted or is still running, so the same command can finish it. The others are not helped by a retry.
 * `search_cut_short`: the search for other copies stopped early, and only a search with the purged text, which GBrain does not keep, can finish it.
 * `text_removal_not_supported`: this version cannot remove or rule out every copy of the text.
 * `page_file_present`: a page purge's file is still there, or there again; for a fact, a page file GBrain left alone still has the text (`held_files`).
 * A page purge also has `attached_file_present` (a file attached to it could not be deleted from the file storage), `stored_file_kept` (a stored file may be the only copy, so the purge kept it) and `last_commit_not_updated` (the last commit has its text until the user commits).
 */
export type PurgeIncompleteReason = 'temporary' | 'search_cut_short' | 'text_removal_not_supported' | 'page_file_present' | 'attached_file_present' | 'stored_file_kept' | 'last_commit_not_updated' | 'page_folder_not_checked';
export interface PurgeReceipt {
  summary: string;
  fact_id: number;
  /** gbrain_fact_fingerprint of the claim: the receipt's content hash. Guessable for short claims. */
  fact_hash: string;
  hash8: string;
  source_id: string;
  subject: string;
  visibility: string;
  /** Set when the claim was purged under both labels. */
  labels?: string[];
  residuals: StoreReport[];
  stores: StoreReport[];
  vector_probe: Record<string, unknown>;
  /** What a search found of the purged wording, or could not read (purge-places.ts): help, not proof. */
  places: PurgePlace[];
  /** The same statement saved about someone else, which stays: its fact id, and whom it is about when it is world-visible. */
  separate_facts: SeparateFact[];
  message?: string;
  next: string[];
  tell_user_to_run?: { argv: string[]; why: string };
}

export { carriesClaimSql };
export const claimNeedles = (claim: string): [string, string] => [claim.toLowerCase(), JSON.stringify(claim.toLowerCase()).slice(1, -1)];
/** GBRA-217: the claim folded as a stored change reason is (canonicalChangeReason), lowercased: how a reason quoting it reads. */
export const reasonNeedle = (claim: string): string => (canonicalChangeReason(claim) ?? claim).toLowerCase();

export const PURGE_PROBE_LIMITS = { rows: 1000, statementMs: 2_000, totalMs: 20_000, gitBytes: 64 * 1024 * 1024, gitMs: 10_000 } as const;
let probeLimits: { rows: number; statementMs: number; totalMs: number } = { ...PURGE_PROBE_LIMITS };
/** Test seam: shrink the probe bounds (null restores them). */
export function __setPurgeProbeLimitsForTests(limits: Partial<typeof probeLimits> | null): void {
  probeLimits = limits ? { ...probeLimits, ...limits } : { ...PURGE_PROBE_LIMITS };
}

/**
 * Wave B (spec 11): which segmented bodies of the source state one of `needles`, case-insensitively: live pages
 * (`pages`) or retained versions (`page_versions`), each scanned one segment at a time with the tail of the
 * previous segment carried over the needle's length (a forced cut can split prose). Bounded like every probe.
 */
async function segmentedProse(engine: BrainEngine, sourceId: string, needles: readonly string[], deadline: number, store: 'pages' | 'page_versions'):
  Promise<{ hits: Array<{ slug: string; version_id?: number }> } | { unverified: string }> {
  const bodies = store === 'pages'
    ? await engine.listSegmentedPageBodies(sourceId, probeLimits.rows + 1)
    : await engine.listSegmentedVersionBodies(sourceId, probeLimits.rows + 1);
  if (bodies.length > probeLimits.rows) return { unverified: 'row_bound' };
  const hits: Array<{ slug: string; version_id?: number }> = [];
  for (const body of bodies) {
    const found = await segmentedBodyContains(engine, Number(body.page_id), sourceId, needles,
      { deadline, ...(body.generation === null ? {} : { generation: Number(body.generation) }) });
    if (found === 'deadline') return { unverified: 'verification_deadline' };
    if (found) hits.push({ slug: body.slug, ...(body.version_id === null ? {} : { version_id: Number(body.version_id) }) });
  }
  return { hits };
}

/** A page-text store's report with its segmented bodies folded in: a body still stating the claim is prose, a stopped scan is unverified. */
async function withSegmentedProse(engine: BrainEngine, report: StoreReport, sourceId: string, needles: readonly string[], deadline: number): Promise<StoreReport> {
  if (report.status === 'would_remove' || report.status === 'incomplete' || report.status === 'unverified') return report;
  const scan = await segmentedProse(engine, sourceId, needles, deadline, report.store as 'pages' | 'page_versions');
  if ('unverified' in scan) return { ...report, status: 'unverified', reason: scan.unverified };
  if (!scan.hits.length) return report;
  return { ...report, status: 'out_of_scope', reason: 'source_prose', remaining: (report.remaining ?? 0) + scan.hits.length,
    items: [...(report.items ?? []), ...scan.hits].slice(0, 20),
    detail: 'The claim text survives outside a facts fence (page prose); purge the page or edit it to remove it.' };
}

/**
 * Segment texts of the source holding the claim's exact bytes: a text no manifest row references any more is a
 * residual of the sweep (`incomplete`); a referenced one is a body's prose, reported with that body.
 */
async function segmentTextReport(engine: BrainEngine, sourceId: string, needles: readonly string[], removed: number, deadline: number): Promise<StoreReport> {
  const list = needles.filter(Boolean).slice(0, 32);
  const carrying = `SELECT 1 FROM page_segment_texts t WHERE t.source_id=$1 AND EXISTS (SELECT 1 FROM unnest($2::text[]) n WHERE position(convert_to(n,'UTF8') in t.body)>0)`;
  const referenced = 'EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=t.source_id AND m.sha256=t.sha256)';
  const orphaned = await boundedCount(engine, `${carrying} AND NOT ${referenced}`, [sourceId, list], deadline);
  if ('unverified' in orphaned) return { store: 'page_segment_texts', status: 'unverified', reason: orphaned.unverified, removed };
  if (orphaned.count) return { store: 'page_segment_texts', status: 'incomplete', remaining: orphaned.count, removed };
  const kept = await boundedCount(engine, `${carrying} AND ${referenced}`, [sourceId, list], deadline);
  if ('unverified' in kept) return { store: 'page_segment_texts', status: 'unverified', reason: kept.unverified, removed };
  return kept.count
    ? { store: 'page_segment_texts', status: 'out_of_scope', reason: 'source_prose', remaining: kept.count, removed,
      detail: 'Segments of live pages or retained versions still state the text outside a facts fence; they are listed under pages and page_versions.' }
    : { store: 'page_segment_texts', status: removed ? 'deleted' : 'not_present', removed };
}

/**
 * Derivation rows holding the claim, matched and scoped as the purge sweeps them (segment-derive.ts
 * derivationHoldsClaimSql, derivationSweepScopeSql): a row the sweep covers is a residual (`incomplete`); a row of a
 * live segment of a page the purge did not rewrite is that page's prose, reported with it. The source's rows are walked
 * in primary-key order, segment-derive.ts derivationBatchRows() per statement, each under the probe's statement bound; a
 * statement that outruns it is read again in half as many rows, down to one row, and a single row that still outruns it
 * leaves the store unverified. A probe that stops (a deadline or its row bound) after a statement counted a row holding
 * the claim reports what it found, the stop as `probe`: a row the sweep covers makes the store `incomplete`, a row of a
 * live segment of another page `out_of_scope`. Only when no statement that ran counted one and the purge's own sweep
 * already ended verified (`sweepVerified`: its record is gone, removed only after a walk that deleted nothing) does a
 * probe stopped by a deadline report the sweep's result instead, with the deadline it hit as `probe`.
 */
async function derivationTextReport(engine: BrainEngine, sourceId: string, pageIds: readonly number[], claims: readonly string[], removed: number,
  deadline: number, sweepVerified: boolean): Promise<StoreReport> {
  const { needles, patterns } = await derivationNeedles(engine, claims);
  if (!needles.length) return { store: 'page_segment_derivations', status: removed ? 'deleted' : 'not_present', removed };
  let swept = 0, kept = 0;
  const unverified = (reason: string): StoreReport => {
    if (swept) return { store: 'page_segment_derivations', status: 'incomplete', remaining: swept, removed, probe: reason,
      detail: `The receipt's probe stopped (${reason}) after it counted ${swept} stored result(s) the sweep covers still holding the claim; there may be more.` };
    if (kept) return { store: 'page_segment_derivations', status: 'out_of_scope', reason: 'source_prose', remaining: kept, removed, probe: reason,
      detail: `The receipt's probe stopped (${reason}) after it counted ${kept} derivation(s) of live segments of pages the purge did not rewrite that hold the text their prose still states; they are listed under pages.` };
    return sweepVerified && reason !== 'row_bound'
      ? { store: 'page_segment_derivations', status: removed ? 'deleted' : 'not_present', removed, reason: 'verified_by_sweep', probe: reason,
        detail: `The receipt's probe stopped at its deadline (${reason}) before any statement that ran counted a stored result holding the claim; the purge's sweep had already verified that no stored result it covers holds it. Results of live segments of other pages that still state it are listed under pages.` }
      : { store: 'page_segment_derivations', status: 'unverified', reason, removed };
  };
  let cursor: DerivationKey | null = null;
  let rows = derivationBatchRows();
  for (;;) {
    if (performance.now() > deadline) return unverified('verification_deadline');
    let row: { scanned: number; normalized: number; swept: number; kept: number; last_page: number | null; last_pipeline: string | null; last_occurrence: string | null };
    try {
      row = await engine.transaction(async tx => {
        await tx.setPurgeProbeTimeout(probeLimits.statementMs);
        await faultPoint('purge:derivation_probe', { sourceId, round: rows });
        const counted = await tx.probePurgeDerivations(sourceId, needles, [...pageIds], patterns, cursor, rows);
        return counted;
      });
    } catch (error) {
      if (getCode(error) !== '57014') throw error;
      if (rows === 1) return unverified('statement_deadline');
      rows = Math.floor(rows / 2);
      continue;
    }
    recordDerivationStatement({ phase: 'probe', scanned: Number(row.scanned), normalized: Number(row.normalized) });
    swept += Number(row.swept);
    kept += Number(row.kept);
    if (swept > probeLimits.rows || kept > probeLimits.rows) return unverified('row_bound');
    if (Number(row.scanned) < rows) break;
    cursor = [Number(row.last_page), row.last_pipeline!, String(row.last_occurrence)];
  }
  if (swept) return { store: 'page_segment_derivations', status: 'incomplete', remaining: swept, removed };
  return kept
    ? { store: 'page_segment_derivations', status: 'out_of_scope', reason: 'source_prose', remaining: kept, removed,
      detail: 'Derivations of live segments of pages the purge did not rewrite hold the text their prose still states; they are listed under pages.' }
    : { store: 'page_segment_derivations', status: removed ? 'deleted' : 'not_present', removed };
}

type ProbeResult = { count: number } | { unverified: string };

/** #6911: a rebuildable cache table that does not exist holds nothing to verify. */
const missingCache = (store: string): StoreReport => ({ store, status: 'not_present', removed: 0, reason: 'table_missing',
  detail: `The ${store} table does not exist on this brain; it is a rebuildable cache, so there was nothing to clear. gbrain doctor reports it under schema_missing_tables.` });

/**
 * One bounded inventory probe through the engine's typed probe (`countPurgeProbe`), under the same deadline, row bound
 * and statement time as boundedCount. A probe with nothing to search counts 0 without a statement.
 */
async function boundedProbe(engine: BrainEngine, probe: PurgeProbe, deadline: number): Promise<ProbeResult> {
  if (!purgeProbeSelect(probe)) return { count: 0 };
  if (performance.now() > deadline) return { unverified: 'verification_deadline' };
  try {
    return await engine.transaction(async tx => {
      await tx.setPurgeProbeTimeout(probeLimits.statementMs);
      const count = await tx.countPurgeProbe(probe, probeLimits.rows);
      return count > probeLimits.rows ? { unverified: 'row_bound' } : { count };
    });
  } catch (error) {
    if (getCode(error) === '57014') return { unverified: 'statement_deadline' };
    throw error;
  }
}

/** One bounded probe: `sql` selects matching rows (no LIMIT); the adapter caps rows and the statement time. */
async function boundedCount(engine: BrainEngine, sql: string, params: unknown[], deadline: number): Promise<ProbeResult> {
  if (performance.now() > deadline) return { unverified: 'verification_deadline' };
  try {
    return await engine.transaction(async tx => {
      await tx.setPurgeProbeTimeout(probeLimits.statementMs);
      const [row] = await tx.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql} LIMIT ${probeLimits.rows + 1}) bounded`, params);
      const count = Number(row?.n ?? 0);
      return count > probeLimits.rows ? { unverified: 'row_bound' } : { count };
    });
  } catch (error) {
    if (getCode(error) === '57014') return { unverified: 'statement_deadline' };
    throw error;
  }
}

const textMatch = (column: string, at: number) => `(strpos(lower(${column}::text),$${at})>0 OR strpos(lower(${column}::text),$${at + 1})>0)`;

/**
 * Probe one inventory table for any of `needles` (exact, case-insensitive; JSON also in its escaped form; bytea stores
 * byte-exact), scoped to the source when the table has one (purge-plan-statements.ts purgeProbeSelect).
 */
async function probeTable(engine: BrainEngine, entry: InventoryEntry, sourceId: string, needles: readonly string[], deadline: number): Promise<ProbeResult> {
  return boundedProbe(engine, { kind: 'table', table: entry.table, sourceId, needles, ...(entry.probe ? { probe: entry.probe } : {}) }, deadline);
}

let namedRowProbes = true;
/** Forced-probe seam: false restores the count-only generic adapter for these stores. */
export function __setNamedRowProbesForTests(enabled: boolean): void { namedRowProbes = enabled; }

async function probeNamedRows(engine: BrainEngine, entry: InventoryEntry, sourceId: string, needles: readonly string[], deadline: number): Promise<StoreReport> {
  const probe = { kind: 'named', table: entry.table as keyof typeof NAMED_ROW_PROBES, sourceId, needles } as const;
  if (!purgeProbeSelect(probe)) return { store: entry.table, status: 'not_present' };
  const counted = await boundedProbe(engine, probe, deadline);
  if ('unverified' in counted) return { store: entry.table, status: 'unverified', reason: counted.unverified };
  if (!counted.count) return { store: entry.table, status: 'not_present' };
  const items = await engine.listPurgeProbeItems(probe);
  return { store: entry.table, status: 'out_of_scope', reason: 'probed_reported', remaining: counted.count, items,
    detail: `${counted.count} row(s) still carry the purged text (listed in items, up to 20); purge does not rewrite this store, so edit or remove them.` };
}

async function boundedItems(engine: BrainEngine, sql: string, params: unknown[]): Promise<string[]> {
  return (await engine.executeRaw<{ item: string }>(`SELECT * FROM (${sql}) q ORDER BY item COLLATE "C" LIMIT 20`, params)).map(r => r.item);
}

/** W1 (BELIEF_LEDGER.md 6.5): a queued effect whose payload still carries the purged text would write it back after the purge. */
async function effectPayloadReport(engine: BrainEngine, sourceId: string, needles: readonly string[], deadline: number, removed: number,
  page?: { slug: string; reasons: readonly string[] }): Promise<StoreReport> {
  const list = needles.filter(Boolean).slice(0, 32);
  const reasons = (page?.reasons ?? []).filter(Boolean).slice(0, 32);
  if (!list.length && !reasons.length) return { store: 'persistence_effects', status: 'not_present' };
  const forms = (n: string) => [n.toLowerCase(), JSON.stringify(n).slice(1, -1).toLowerCase()];
  const params: unknown[] = [sourceId, ...list.flatMap(forms)];
  const ors = list.flatMap((_, i) => ['data', 'outcome', 'recovery'].map(c => textMatch(`COALESCE(e.${c}::text,'')`, 2 + i * 2)));
  // GBRA-217: a purged page's reasons are searched in its own Git effects only (a short reason is not a claim).
  if (page && reasons.length) {
    const at = params.push(page.slug);
    params.push(...reasons.flatMap(forms));
    ors.push(`(e.kind = 'git' AND e.data->>'slug' = $${at} AND (${reasons.map((_, i) => textMatch('e.data', at + 1 + i * 2)).join(' OR ')}))`);
  }
  const sql = `SELECT 'effect:' || e.id || ' ' || e.kind || ' ' || e.state AS item FROM persistence_effects e WHERE e.source_id = $1 AND (${ors.join(' OR ')})`;
  const counted = await boundedCount(engine, sql, params, deadline);
  if ('unverified' in counted) return { store: 'persistence_effects', status: 'unverified', reason: counted.unverified, removed };
  if (!counted.count) return { store: 'persistence_effects', status: removed ? 'deleted' : 'not_present', removed };
  const items = await boundedItems(engine, sql, params);
  return { store: 'persistence_effects', status: 'incomplete', remaining: counted.count, items, removed,
    detail: 'Queued or recorded effects still carry the purged text in their payload, so running them could write it back.' };
}

/**
 * The belief ledger after its purge redaction (BELIEF_LEDGER.md 6.5): a carrying field still quoting the claim is
 * `incomplete`; the redacted fields are named; a live row whose own context quotes the claim survives the purge and is
 * named as `fact_context` (`out_of_scope: source_prose`) so the user can edit it.
 */
/** Every string inside a recorded value, with the field it sits under. */
function valueStrings(value: unknown, field = ''): Array<[string, string]> {
  if (typeof value === 'string') return [[field, value]];
  if (Array.isArray(value)) return value.flatMap(v => valueStrings(v, field));
  if (value && typeof value === 'object') return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => valueStrings(v, field || k));
  return [];
}

/**
 * W1 (BELIEF_LEDGER.md 6.5): what recorded history still says about the claims. Every value is read in keyset
 * batches and matched in JS (case folded like the purge passes, #11). A carrying field still quoting a claim is a
 * redaction the purge missed (`incomplete`); any other field (another subject's longer claim, #12) is history the
 * purge does not rewrite, reported by key as `out_of_scope`.
 */
async function ledgerReports(engine: BrainEngine, sourceId: string, claims: readonly string[], ledger: LedgerPurgeReport | null | undefined, deadline: number): Promise<StoreReport[]> {
  const forms = claimForms(claims);
  if (!forms.length) return [];
  const redacted = ledger?.redacted_fields ?? [];
  const removed = (ledger?.purged_events ?? 0) + redacted.length;
  const missed: string[] = [], other: string[] = [];
  let unverified: string | null = null;
  for (let after = 0; ;) {
    if (performance.now() > deadline) { unverified = 'verification_deadline'; break; }
    const rows = await engine.listBeliefEventsForPurgeProbe(sourceId, after);
    if (!rows.length) break;
    after = Number(rows[rows.length - 1]!.id);
    for (const row of rows) {
      const value = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
      for (const [field, text] of valueStrings(value)) {
        if (!quotes(text, forms)) continue;
        ((CARRYING_FIELDS[row.subject_kind] ?? []).includes(field) ? missed : other).push(`${field}@${row.subject_key}`);
      }
    }
    if (rows.length < 1000) break;
  }
  const items = [...new Set(redacted.map(r => `${r.field}@${r.subject_key}`))].slice(0, 20);
  const reports: StoreReport[] = [unverified ? { store: 'belief_events', status: 'unverified', reason: unverified, removed }
    : missed.length ? { store: 'belief_events', status: 'incomplete', remaining: missed.length, removed, items: [...new Set(missed)].slice(0, 20) }
      : other.length ? { store: 'belief_events', status: 'out_of_scope', reason: 'probed_reported', remaining: new Set(other).size, removed, items: [...new Set(other)].slice(0, 20),
        detail: 'These recorded events belong to other subjects whose own value quotes the purged claim (a longer claim, say); purge redacts only the purged keys and the fields that quote them. Purge those subjects too to remove them.' }
        : { store: 'belief_events', status: removed ? 'deleted' : 'not_present', removed, ...(items.length ? { items,
          detail: 'Recorded history keeps each event\'s skeleton; the purged values and every carrying field that quoted them now read as the redaction marker.' } : {}) }];
  const live: number[] = [];
  for (let after = 0; live.length < 20 && performance.now() <= deadline; ) {
    const rows = await engine.listFactContextsForPurgeProbe(sourceId, after);
    if (!rows.length) break;
    after = Number(rows[rows.length - 1]!.id);
    for (const r of rows) if (live.length < 20 && quotes(r.context, forms)) live.push(Number(r.id));
    if (rows.length < 1000) break;
  }
  if (live.length) {
    const keys = [...new Set([...(ledger?.live_carriers ?? []), ...redacted].filter(r => r.field === 'context').map(r => r.subject_key))].slice(0, 20);
    reports.push({ store: 'fact_context', status: 'out_of_scope', reason: 'source_prose', remaining: live.length, items: [...live.map(id => `f${id}`), ...keys],
      detail: 'These live facts quote the purged claim in their context, which purge leaves as it is; their recorded history shows the redaction marker until the owner replaces the context. Edit them.' });
  }
  return reports;
}

/** The generic adapter for a `probed_reported` inventory entry. */
async function probeInventoryStore(engine: BrainEngine, entry: InventoryEntry, sourceId: string, needles: readonly string[], deadline: number): Promise<StoreReport> {
  if (namedRowProbes && Object.hasOwn(NAMED_ROW_PROBES, entry.table)) return probeNamedRows(engine, entry, sourceId, needles, deadline);
  const result = await probeTable(engine, entry, sourceId, needles, deadline);
  if ('unverified' in result) return { store: entry.table, status: 'unverified', reason: result.unverified };
  return result.count
    ? { store: entry.table, status: 'out_of_scope', reason: 'probed_reported', remaining: result.count,
      detail: `${result.count} row(s) still mention the purged text; purge does not rewrite this store${entry.columns.includes('source_id') ? '' : ' (probed brain-wide)'}.` }
    : { store: entry.table, status: 'not_present' };
}

/**
 * CEO-22: every swept inventory store appears in a receipt. A swept store
 * without its own adapter is probed for the purged text: still present is
 * `incomplete`; absent is `deleted` when the sweep removed rows there, else
 * `not_present`.
 */
async function sweptInventoryReports(engine: BrainEngine, reported: ReadonlySet<string>, sourceId: string, needles: readonly string[],
  removed: StoreCount, deadline: number, dryRun: boolean): Promise<StoreReport[]> {
  const reports: StoreReport[] = [];
  for (const entry of DELETION_INVENTORY) {
    if (entry.class !== 'swept' || reported.has(entry.table)) continue;
    if (entry.postgresOnly && !isPostgresEngine(engine)) continue;
    const planned = removed[entry.table] ?? 0;
    if (dryRun) { reports.push({ store: entry.table, status: planned ? 'would_remove' : 'not_present', removed: planned }); continue; }
    const result = await probeTable(engine, entry, sourceId, needles, deadline);
    if ('unverified' in result) reports.push({ store: entry.table, status: 'unverified', reason: result.unverified, removed: planned });
    else if (result.count) reports.push({ store: entry.table, status: 'incomplete', remaining: result.count, removed: planned });
    else reports.push({ store: entry.table, status: planned ? 'deleted' : 'not_present', removed: planned });
  }
  return reports;
}

/** Lowercased, with every spelling of a table cell's line break (`<br/>`, `<br />`) the way escapeFenceCell writes it. */
const oneBreak = (text: string) => text.toLowerCase().replace(/<br\s*\/?>/g, '<br>');

/** Commits in the page files' history that add or remove the claim's fence cell. The pattern never enters argv. */
export async function gitResidualCommits(root: string, paths: readonly string[], claim: string, limits = { bytes: PURGE_PROBE_LIMITS.gitBytes, ms: PURGE_PROBE_LIMITS.gitMs }):
  Promise<StoreReport> {
  if (!paths.length || !existsSync(join(root, '.git'))) return { store: 'git_history', status: 'out_of_reach', reason: 'no_repository', detail: 'No brain repository is recorded for these pages.' };
  const needles = [oneBreak(escapeFenceCell(claim)), oneBreak(claim)];
  return new Promise(resolve => {
    const child = spawn('git', ['-C', root, 'log', '--all', '--format=commit %H %cI', '-p', '--no-color', '--no-ext-diff', '--', ...literalPathspecs(paths)],
      { stdio: ['ignore', 'pipe', 'ignore'], env: gitChildEnv({ GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }) });
    const commits: Array<{ commit: string; committed_at: string }> = [];
    let current: { commit: string; committed_at: string } | null = null, bytes = 0, tail = '', bounded: string | null = null;
    const timer = setTimeout(() => { bounded = 'deadline'; child.kill('SIGKILL'); }, limits.ms);
    const scan = (line: string) => {
      if (line.startsWith('commit ')) { const [, commit, at] = line.split(' '); current = { commit, committed_at: at }; return; }
      if (!current || commits.at(-1)?.commit === current.commit) return;
      if ((line.startsWith('+') || line.startsWith('-')) && !line.startsWith('+++') && !line.startsWith('---')) {
        const lower = oneBreak(line);
        if (needles.some(n => lower.includes(n))) commits.push(current);
      }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > limits.bytes) { bounded = 'byte_bound'; child.kill('SIGKILL'); return; }
      const lines = (tail + chunk.toString('utf8')).split('\n');
      tail = lines.pop() ?? '';
      for (const line of lines) scan(line);
    });
    child.on('error', () => { clearTimeout(timer); resolve({ store: 'git_history', status: 'out_of_reach', reason: 'git_unavailable' }); });
    child.on('close', () => {
      clearTimeout(timer);
      if (tail) scan(tail);
      const items = commits.slice(0, 50);
      resolve({ store: 'git_history', status: bounded ? 'unverified' : 'out_of_reach', ...(bounded ? { reason: bounded } : {}), remaining: commits.length, items,
        detail: commits.length ? `${commits.length} commit(s) in this repository's history add or remove the row; purge never rewrites history (other clones and remotes have their own copies).`
          : 'No commit in the page files\' recorded history carries the row.' });
    });
  });
}

/** The files of the pages a fact purge rewrote, where Git still has a row of the fact. GBrain commits page files only where Git durability is on; elsewhere the user does. */
async function rewrittenFileCopies(engine: BrainEngine, request: string, sourceId: string, purged: { hashes: string[]; visibility?: string; subject?: string; added?: readonly string[] }): Promise<FolderCopies> {
  const files = purged.hashes.length ? await engine.listPageSourcePathsForPurge(await listPurgeFilePages(engine.executeRaw.bind(engine), request)) : [];
  return readFolderCopies(engine, sourceId, files.map(f => ({ slug: f.slug, path: f.source_path })), async text => {
    const claims = [...withdrawalFenceBlocks(text).flatMap(block => block.parsed.facts.filter(f => (!purged.visibility || f.visibility === purged.visibility) && (!purged.added?.includes(f.visibility) || !f.entity?.includes('/') || purged.subject === '*' || f.entity === purged.subject))), ...parseTakesFence(text).takes].map(row => row.claim);
    return claims.length > 0 && await anyClaimHasFingerprint(engine.executeRaw.bind(engine), claims, purged.hashes);
  });
}

async function pageFilePaths(engine: BrainEngine, sourceId: string, pageIds: number[]): Promise<{ root: string | null; paths: string[]; files: string[]; slugs: Map<string, string> }> {
  const root = (await sourcePageFolder(engine, sourceId))?.path ?? null;
  if (!root || !pageIds.length) return { root, paths: [], files: [], slugs: new Map() };
  const rows = await engine.listPageSourcePathsForPurge(pageIds);
  const paths = rows.map(r => r.source_path);
  return { root, paths, files: paths.map(p => join(root, p)), slugs: new Map(rows.map(r => [r.source_path, r.slug])) };
}

/** The canonical files, their .tmp evidence and the failure log; the .tmp copy carrying the claim is deleted. */
function onDiskReports({ files, paths }: { files: string[]; paths: string[] }, claim: string, dryRun: boolean): StoreReport[] {
  const carrying = (path: string, holds: (text: string) => boolean) => { try { return existsSync(path) && holds(readFileSync(path, 'utf8')); } catch { return false; } };
  const plain = (text: string) => text.toLowerCase().includes(claim.toLowerCase());
  const plainOrCell = (text: string) => plain(text) || oneBreak(text).includes(oneBreak(escapeFenceCell(claim)));
  const stale = files.filter(path => carrying(path, plainOrCell));
  const tmp = files.map(f => `${f}.tmp`).filter(path => carrying(path, plain));
  const tmpKept = files.filter(f => !tmp.includes(`${f}.tmp`) && carrying(`${f}.tmp`, plainOrCell));
  if (!dryRun) for (const path of tmp) { try { unlinkSync(path); } catch { /* reported below */ } }
  const tmpLeft = dryRun ? tmp : tmp.filter(existsSync);
  const log = carrying(gbrainPath('facts.write_failures.jsonl'), plain);
  return [
    { store: 'canonical_markdown', status: !files.length ? 'not_present' : stale.length ? (dryRun ? 'would_remove' : 'out_of_scope') : (dryRun ? 'not_present' : 'deleted'),
      ...(!files.length ? { detail: 'No page file is recorded for the affected pages (database-only source).' } : {}),
      ...(stale.length ? { remaining: stale.length, reason: dryRun ? undefined : 'pending_mirror_or_prose',
        items: stale.map(path => paths[files.indexOf(path)]!).slice(0, 20),
        detail: dryRun ? 'The mirror effect rewrites these files after commit.' : `These page files still carry the claim: ${stale.map(path => paths[files.indexOf(path)]!).slice(0, 20).join(', ')}. The mirror effect has not run yet, the file has an edit the page lacks, the source has no managed checkout, or the text is prose outside the fence.` } : {}) },
    { store: 'fence_tmp_evidence', status: tmpLeft.length ? (dryRun ? 'would_remove' : 'incomplete') : tmpKept.length ? 'out_of_scope' : tmp.length ? 'deleted' : 'not_present', ...(tmp.length ? { removed: dryRun ? 0 : tmp.length - tmpLeft.length } : {}),
      ...(tmpKept.length ? { remaining: tmpKept.length, detail: `These files carry the claim and stay, because they can hold other text too: ${tmpKept.map(path => `${paths[files.indexOf(path)]!}.tmp`).slice(0, 20).join(', ')}. Delete them by hand if you don't need them.` } : {}) },
    { store: 'facts_write_failures_log', status: log ? 'out_of_reach' : 'not_present', ...(log ? { detail: '~/.gbrain/facts.write_failures.jsonl mentions the claim; edit it by hand if needed.' } : {}) },
  ];
}

/** Same-model nearest neighbours of the purged fact's embedding: paraphrase candidates, never a gate. */
async function vectorProbe(engine: BrainEngine, target: PurgeTarget): Promise<Record<string, unknown>> {
  if (!target.embedding || !target.embedding_model) return { status: 'skipped', reason: 'no_embedding', gate: false };
  try {
    const rows = await engine.listNearestFactsForPurge(target.embedding, target.source_id, target.embedding_model, target.fact);
    return { status: 'checked', gate: false, model: target.embedding_model,
      candidates: rows.map(r => ({ fact_id: Number(r.id), similarity: Math.round(Number(r.similarity) * 1000) / 1000, contains_claim: r.contains_claim === true })),
      note: 'Nearest same-model facts are possible rewordings for the user to review; a neighbour always exists, so this is not a residual count.' };
  } catch {
    return { status: 'skipped', reason: 'model_or_dimension_mismatch', gate: false };
  }
}

/** The claim as the stores write it: plain, as a fence cell, and folded as a stored change reason is. */
export const claimTexts = (claim: string): string[] => [...new Set([claim, escapeFenceCell(claim), canonicalChangeReason(claim) ?? claim])];

function mirroredTimelineReport(search: PlaceSearch, count: { planned: readonly { slug: string }[]; records?: PurgePlan['mirroredRecords'] } | { removed: number }): StoreReport {
  const store = 'mirrored_timeline_entries';
  const records = 'planned' in count && count.records ? Object.entries(count.records).filter(([, ids]) => ids.length).map(([kind, ids]) => `${ids.length} ${kind === 'trust_proposals' ? 'trust proposal(s)' : 'write-gate receipt(s)'}`) : [];
  if ('planned' in count) return { store, ...(records.length ? { detail: `with ${records.join(' and ')} about them` } : {}), status: count.planned.length ? 'would_remove' : 'not_present', removed: count.planned.length, ...(count.planned.length ? { items: count.planned.map(t => ({ slug: shownName(t.slug, search.withheld) })) } : {}) };
  const left = search.places.find(p => p.place === 'timeline_entries' && p.status === 'found' && p.holds !== 'quoted');
  if (left) return { store, status: 'incomplete', removed: count.removed, remaining: left.count, items: left.where.map(slug => ({ slug })) };
  const open = search.places.find(p => p.status === 'unchecked' && ['timeline_entries', 'every_place'].includes(p.place));
  if (open) return { store, status: 'unverified', reason: open.reason, removed: count.removed };
  return { store, status: count.removed ? 'deleted' : 'not_present', removed: count.removed };
}

/** Build the receipt: swept-store verification (or would-remove counts on a dry run), probes, residuals first. */
export async function verifyFactPurge(engine: BrainEngine, input: { target: PurgeTarget; plan: PurgePlan; dryRun: boolean; removed?: StoreCount;
  prose?: Array<{ slug: string; version_id: number }>; vacuum?: boolean; ledger?: LedgerPurgeReport | null; sweepVerified?: boolean;
  /** GBRA-217 (A7): the source's commits whose change reason quoted the claim, tombstoned; absent without a Git checkout. */
  reasonCommits?: { tombstoned: number; commits: number; limited: boolean };
  /** The purge request, whose check record (readPurgeCheck) keeps what this search leaves open. */
  request?: string }): Promise<PurgeReceipt> {
  const { target, plan, dryRun } = input;
  const files = await pageFilePaths(engine, target.source_id, plan.pages.map(page => page.page_id));
  // A page file whose rewrite is still queued is named by `purgeCompletion`; once nothing is queued, a file that holds the fact is a leftover like any other.
  const rewriting = dryRun || input.request && await hasQueuedPurgeWork(engine.executeRaw.bind(engine), target.source_id, input.request) ? files.slugs : undefined;
  const search = await searchPurgePlaces(engine, { sourceId: target.source_id, factIds: plan.factIds, ...(dryRun ? { names: claimTexts(target.fact), planned: (plan.mirroredTimeline ?? []).map(t => t.slug) } : { claims: claimTexts(target.fact) }), rewriting, request: input.request, sweeps: input.request ? [input.request] : [] });
  const deadline = performance.now() + probeLimits.totalMs;
  const claim = target.fact, needle = claim.toLowerCase(), src = target.source_id;
  const removed = input.removed ?? {};
  const stores: StoreReport[] = [];
  const swept = async (store: string, sql: string, params: unknown[], planned: number, removedCount: number | undefined, onRemaining: Omit<StoreReport, 'store'> = { status: 'incomplete' }) => {
    if (dryRun) { stores.push({ store, status: planned ? 'would_remove' : 'not_present', removed: planned }); return; }
    const result = await boundedCount(engine, sql, params, deadline);
    if ('unverified' in result) stores.push({ store, status: 'unverified', reason: result.unverified, removed: removedCount ?? 0 });
    else if (result.count) stores.push({ store, removed: removedCount ?? 0, remaining: result.count, ...onRemaining });
    else stores.push({ store, status: removedCount ? 'deleted' : 'not_present', removed: removedCount ?? 0 });
  };
  await swept('facts', `SELECT 1 FROM facts WHERE source_id=$1 AND visibility=ANY($2::text[]) AND gbrain_fact_fingerprint(fact)=$3 AND ($4='*' OR entity_slug=$4) AND NOT ${outcomeMarkerSql('facts')}`,
    [src, plan.labels, target.fact_hash, plan.subject], plan.factIds.length, removed.facts);
  await swept('takes', `SELECT 1 FROM takes k JOIN pages p ON p.id=k.page_id WHERE p.source_id=$1 AND gbrain_fact_fingerprint(k.claim)=$2 AND ($3='*' OR p.slug=$3)`,
    [src, target.fact_hash, plan.subject], plan.takes.length, removed.takes);
  stores.push(mirroredTimelineReport(search, dryRun ? { planned: plan.mirroredTimeline ?? [], records: plan.mirroredRecords } : { removed: removed.mirrored_timeline_entries ?? 0 }));
  const prose = { status: 'out_of_scope' as const, reason: 'source_prose', detail: 'The claim text survives outside a facts fence (page prose, title or frontmatter); purge the page or edit it to remove it.' };
  await swept('pages', `SELECT 1 FROM pages p WHERE p.source_id=$1 AND p.deleted_at IS NULL AND ${carriesClaimSql('p', 2)}`,
    [src, ...claimNeedles(claim)], plan.pages.length, removed.pages, prose);
  stores[stores.length - 1] = await withSegmentedProse(engine, stores[stores.length - 1]!, src, [claim], deadline);
  await swept('content_chunks', `SELECT 1 FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.source_id=$1 AND strpos(lower(c.chunk_text),$2)>0`,
    [src, needle], plan.pages.length, removed.chunks, prose);
  await swept('page_versions', `SELECT 1 FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.source_id=$1
    AND (${carriesClaimSql('v', 2)} OR strpos(lower(v.change_reason),$2)>0 OR strpos(lower(v.change_reason),$4)>0)`,
    [src, ...claimNeedles(claim), reasonNeedle(claim)], plan.versions, removed.page_versions, { ...prose, items: (input.prose ?? []).slice(0, 20) });
  stores[stores.length - 1] = await withSegmentedProse(engine, stores[stores.length - 1]!, src, [claim], deadline);
  await swept('persistence_requests', `SELECT 1 FROM persistence_requests WHERE source_id=$1 AND (${['intent', 'outcome', 'error_detail', 'error_message']
      .map(c => `strpos(lower(COALESCE(${c}::text,'')),$2)>0 OR strpos(lower(COALESCE(${c}::text,'')),$3)>0 OR strpos(lower(COALESCE(${c}::text,'')),$4)>0`).join(' OR ')})`,
    [src, needle, JSON.stringify(claim).slice(1, -1).toLowerCase(), JSON.stringify(reasonNeedle(claim)).slice(1, -1)], plan.requests.length, removed.persistence_requests);
  if (!dryRun && !await relationExists(engine, 'query_cache')) stores.push(missingCache('query_cache'));
  else await swept('query_cache', 'SELECT 1 FROM query_cache WHERE $1::text IS NOT NULL', [src], 0, removed.query_cache);
  if (isPostgresEngine(engine)) {
    const pageIds = plan.pages.map(p => p.page_id);
    if (dryRun) {
      stores.push({ store: 'chunk_fts', status: pageIds.length ? 'would_remove' : 'not_present', removed: pageIds.length });
    } else if (!await relationExists(engine, 'chunk_fts')) {
      stores.push(missingCache('chunk_fts'));
    } else if (!pageIds.length) {
      stores.push({ store: 'chunk_fts', status: 'not_present', removed: 0 });
    } else {
      const access = await checkChunkFtsReadability(engine);
      if (access !== 'ok') {
        stores.push({ store: 'chunk_fts', status: 'unverified', reason: access, removed: 0 });
      } else {
        try {
          await swept('chunk_fts',
            // chunk-visibility-ok: purge receipt checks all chunk_fts/content_chunks rows regardless of body_generation so no staged or retired residue survives
            'SELECT 1 FROM content_chunks cc JOIN chunk_fts cf ON cf.chunk_id = cc.id WHERE cc.page_id = ANY($1::int[]) AND (cc.search_vector IS NULL OR cf.search_vector IS DISTINCT FROM cc.search_vector)',
            [pageIds], pageIds.length, removed.chunks);
        } catch (error) {
          if (getCode(error) === '42501') stores.push({ store: 'chunk_fts', status: 'unverified', reason: 'permission_denied', removed: 0 });
          else throw error;
        }
      }
    }
  }
  const refs = plan.factIds.map(String);
  for (const table of ['decide_review_queue', 'decide_review_proposals'] as const) {
    await swept(table, `SELECT 1 FROM ${table} WHERE source_id=$1 AND (a_ref=ANY($2::text[]) OR b_ref=ANY($2::text[]))`, [src, refs], plan.review[table], plan.review[table]);
  }
  await swept('decide_proposals', 'SELECT 1 FROM decide_proposals WHERE source_id=$1 AND (new_fact_id=ANY($2::bigint[]) OR old_fact_id=ANY($2::bigint[]))',
    [src, plan.factIds], plan.review.decide_proposals, plan.review.decide_proposals);
  await swept('take_proposals', 'SELECT 1 FROM take_proposals WHERE source_id=$1 AND gbrain_fact_fingerprint(claim_text)=$2', [src, target.fact_hash], 0, removed.take_proposals);
  await swept('core_edit_notices', 'SELECT 1 FROM core_edit_notices WHERE source_id=$1 AND strpos(lower(base_text),$2)>0', [src, needle], 0, removed.core_edit_notices);
  const kept = keptClaimsSql([claim]);
  const copies = dryRun ? await boundedCount(engine, kept.sql, kept.params(src), deadline) : null;
  await swept('kept_page_rows', kept.sql, kept.params(src), copies && 'count' in copies ? copies.count : 0, removed.kept_page_rows);
  const setAside = await setAsideAccess(engine);
  if (setAside === 'closed') stores.push({ store: SET_ASIDE, status: 'unverified', reason: 'permission_denied', removed: 0 });
  if (setAside === 'open') {
    const aside = setAsideClaimsSql([claim]), planned = dryRun ? await boundedCount(engine, aside.sql, aside.params(src), deadline) : null;
    await swept(SET_ASIDE, aside.sql, aside.params(src), planned && 'count' in planned ? planned.count : 0, removed[SET_ASIDE]);
  }
  stores.push({ store: 'derived_artifacts', status: plan.derived.truncated ? 'unverified' : plan.derived.rows.length ? (dryRun ? 'would_remove' : 'retained_inactive') : 'not_present',
    removed: plan.derived.rows.length, ...(plan.derived.truncated ? { reason: 'derivation_walk_bound' } : {}),
    ...(plan.derived.rows.length ? { detail: 'Model-derived rows built from this fact are hidden and marked needs_rederive; they are not counted as removed text.' } : {}) });
  const legacy = await engine.countLegacyDerivedPages(src);
  if (legacy) stores.push({ store: 'derived_legacy', status: 'unverified', reason: 'legacy_no_derivation_edges', remaining: legacy,
    detail: `${legacy} model-derived page(s) in this source predate derivation edges, so purge cannot tell whether they restate the claim in other words.` });
  if (!dryRun) {
    stores.push(await segmentTextReport(engine, src, [...new Set([claim, escapeFenceCell(claim)])], removed.page_segment_texts ?? 0, deadline));
    stores.push(await derivationTextReport(engine, src, plan.pages.map(page => page.page_id), [claim, escapeFenceCell(claim)], removed.page_segment_derivations ?? 0, deadline,
      input.sweepVerified === true));
    stores.push(...await ledgerReports(engine, src, [claim], input.ledger, deadline));
    stores.push(await effectPayloadReport(engine, src, [...new Set([claim, canonicalChangeReason(claim) ?? claim])], deadline, removed.persistence_effects ?? 0));
  }
  // #9068: only a page purge sweeps the name stores, so a row there holding the claim is another page's name or volunteer pointer.
  for (const [table, probe] of [['context_volunteer_events', ['rationale']], ['mention_gazetteer_entries', ['name_norm']]] as const) {
    stores.push(await probeInventoryStore(engine, { ...DELETION_INVENTORY_BY_TABLE.get(table)!, probe }, src, [claim], deadline));
  }
  stores.push(...await sweptInventoryReports(engine, new Set(stores.map(s => s.store)), src, [claim], removed, deadline, dryRun));
  for (const entry of DELETION_INVENTORY) {
    if (entry.class !== 'out_of_scope' || entry.reason !== 'probed_reported') continue;
    if (entry.postgresOnly && !isPostgresEngine(engine)) continue;
    if (entry.table === 'timeline_entries' && dryRun && (plan.mirroredTimeline?.length ?? 0) > 0) {
      const mirroredIds = plan.mirroredTimeline!.map(t => t.id);
      const nonMirrored = await boundedCount(
        engine,
        `SELECT 1 FROM timeline_entries t JOIN pages p ON p.id=t.page_id
         WHERE p.source_id=$1 AND NOT (t.id = ANY($2::bigint[]))
           AND (strpos(lower(t.summary),$3)>0 OR strpos(lower(COALESCE(t.detail,'')),$3)>0)`,
        [src, mirroredIds, needle],
        deadline,
      );
      if ('unverified' in nonMirrored) stores.push({ store: 'timeline_entries', status: 'unverified', reason: nonMirrored.unverified });
      else if (nonMirrored.count) {
        const items = await boundedItems(
          engine,
          `SELECT 'timeline:' || t.id || ' ' || p.slug || ' ' || t.date::text AS item
           FROM timeline_entries t JOIN pages p ON p.id=t.page_id
           WHERE p.source_id=$1 AND NOT (t.id = ANY($2::bigint[]))
             AND (strpos(lower(t.summary),$3)>0 OR strpos(lower(COALESCE(t.detail,'')),$3)>0)`,
          [src, mirroredIds, needle],
        );
        stores.push({ store: 'timeline_entries', status: 'out_of_scope', reason: 'probed_reported', remaining: nonMirrored.count, items,
          detail: `${nonMirrored.count} non-mirrored row(s) still mention the purged text; purge does not rewrite manual timeline entries.` });
      } else {
        stores.push({ store: 'timeline_entries', status: 'would_remove', removed: mirroredIds.length });
      }
      continue;
    }
    const report = await probeInventoryStore(engine, entry, src, [claim], deadline);
    if (entry.table === 'timeline_entries' && !dryRun && report.status === 'not_present' && (removed.mirrored_timeline_entries ?? 0) > 0) {
      stores.push({ store: 'timeline_entries', status: 'deleted', removed: removed.mirrored_timeline_entries });
    } else {
      stores.push(report);
    }
  }
  const otherScope = await engine.countFactFingerprintLeftovers(src, target.fact_hash, plan.labels.length > 1 ? undefined : target.visibility, plan.subject);
  stores.push(...onDiskReports(files, claim, dryRun));
  let vacuumed: string | null = null;
  if (input.vacuum && !dryRun && engine.kind === 'pglite') {
    vacuumed = await engine.vacuumPurgedTables(await relationExists(engine, 'query_cache')).then(() => 'ran', (error: unknown) => `failed (${(error as Error).message})`);
  }
  const residuals: StoreReport[] = [];
  if (files.root && files.paths.length) residuals.push(await gitResidualCommits(files.root, files.paths, claim));
  for (const r of OUT_OF_REACH_RESIDUALS) {
    if (r.store === 'git_history' && residuals.length) continue;
    const detail = r.store === 'database_physical' ? `${r.detail}${engine.kind === 'pglite' ? (vacuumed === 'ran' ? ' VACUUM ran on the touched tables; filesystem blocks and snapshots may still hold old pages.' : vacuumed ? ` VACUUM of the touched tables ${vacuumed}; rerun with --vacuum.` : ' PGLite has no autovacuum; rerun with --vacuum to compact the touched tables.') : ' On Postgres the operator runs VACUUM; WAL archives, replicas and PITR windows are outside gbrain.'}` : r.detail;
    residuals.push({ store: r.store, status: 'out_of_reach', detail });
  }
  if (input.reasonCommits?.tombstoned || input.reasonCommits?.limited) residuals.push({ store: 'git_commit_messages', status: 'out_of_reach', remaining: input.reasonCommits.tombstoned,
    ...(input.reasonCommits.limited ? { reason: 'reason_scan_limit' } : {}),
    detail: `${input.reasonCommits.tombstoned} commit message reason(s) in this repository quote the claim. Commits already pushed keep their message text, as they keep file history; purge never rewrites them. `
      + 'Each (commit, path) is tombstoned, so no later sync or re-import stores that reason again.'
      + (input.reasonCommits.limited ? ` Only the newest ${input.reasonCommits.commits} commits were checked (--reason-scan-limit); a reason in an older commit could be mirrored again by a re-import.` : '') });
  if (otherScope) residuals.push({ store: 'facts_other_scope', status: 'out_of_scope', reason: plan.subject === '*' ? 'other_visibility' : 'other_subject', remaining: otherScope,
    detail: `${otherScope} fact row(s) state the same claim about another entity or at another visibility; rerun with --all-subjects to purge every entity's copy.` });
  residuals.push(...stores.filter(s => s.reason === 'source_prose' || s.reason === 'probed_reported' || (s.store === 'canonical_markdown' || s.store === 'fence_tmp_evidence') && s.status === 'out_of_scope'));
  // The preview's search has no claim text to look for (the fact is still there), and the purge deletes the timeline rows it found.
  const places = dryRun ? search.places.filter(p => p.place !== 'timeline_entries' && p.place !== 'content_chunks') : search.places;
  if (input.request) await savePurgeCheck(engine, input.request, search);
  const preview = dryRun ? describePlaces(places) : null;
  const next = dryRun
    ? ['Review the residuals with the user, then confirm with the token printed above (gbrain forget <id> --purge asks for it on a terminal).']
    : []; // `purgeCompletion` says what is left to do.
  return {
    summary: dryRun ? 'Dry run: nothing was removed. Counts are what the purge would remove from live stores.'
      : 'Removed from live stores. Residuals below are copies purge cannot reach; this is not physical erasure.',
    fact_id: target.id, fact_hash: target.fact_hash, hash8: target.fact_hash.slice(0, 8), source_id: src, subject: plan.subject, visibility: target.visibility, ...(plan.labels.length > 1 ? { labels: plan.labels } : {}),
    residuals, stores, vector_probe: await vectorProbe(engine, target), places, separate_facts: search.separate, ...(preview?.message ? { message: preview.message } : {}), next,
    ...(engine.kind === 'postgres' && !dryRun ? { tell_user_to_run: { argv: ['psql', '-c', 'VACUUM (VERBOSE) facts, takes, timeline_entries, pages, content_chunks, chunk_fts, page_versions, persistence_requests'],
      why: 'Deleted rows stay in Postgres table pages and WAL until VACUUM and WAL recycling; the operator runs it (gbrain does not on Postgres).' } } : {}),
  };
}

/** In-process context a page purge keeps for its receipt (never journaled): the page's claims as probe needles, and row ids. */
export interface PagePurgeContext { needles: string[]; reasons?: string[]; factIds: number[]; pageId: number; paths: string[]; segmentShas: string[]; segmentClaims?: string[]; ledgerClaims?: string[]; ledger?: LedgerPurgeReport | null; heldDerivedPages?: readonly HeldDerivedPage[] }

/** What the page receipt says about its own lists; not a step that finishes the purge. */
export const PAGE_PURGE_RECEIPT_NOTE = 'Other pages listed under source_prose still state the purged claims; edit or purge them. gbrain pages purges list shows the tombstones.';
const outOfReach = (engine: BrainEngine): StoreReport[] => OUT_OF_REACH_RESIDUALS.map(r => ({ store: r.store, status: 'out_of_reach' as const,
  detail: r.store === 'database_physical' ? `${r.detail}${engine.kind === 'pglite' ? ' PGLite has no autovacuum.' : ' On Postgres the operator runs VACUUM; WAL archives, replicas and PITR windows are outside gbrain.'}` : r.detail }));

/**
 * CEO-4 / C4: the page purge receipt, store by store like the fact receipt. Page-keyed stores are checked by
 * slug and page id; every other swept inventory store and every probed store is searched for the page's claims;
 * other pages whose prose still carries one are listed as `source_prose`; residuals come first.
 */
export async function verifyPagePurge(engine: BrainEngine, input: { sourceId: string; slug: string; requestId: string; removed: StoreCount;
  blobsRemaining: string[]; filesKept?: KeptFiles; context: PagePurgeContext | null; hiddenDerivedPages?: HeldDerivedPagesNotice | null }): Promise<Record<string, unknown>> {
  const { sourceId: src, slug, removed, context } = input;
  const deadline = performance.now() + probeLimits.totalMs;
  const needles = context?.needles ?? [];
  const stores: StoreReport[] = [];
  const keyed = async (store: string, sql: string, params: unknown[]) => {
    const result = await boundedCount(engine, sql, params, deadline);
    const n = removed[store] ?? 0;
    if ('unverified' in result) stores.push({ store, status: 'unverified', reason: result.unverified, removed: n });
    else if (result.count) stores.push({ store, status: 'incomplete', remaining: result.count, removed: n });
    else stores.push({ store, status: n ? 'deleted' : 'not_present', removed: n });
  };
  await keyed('pages', 'SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2', [src, slug]);
  if (context) for (const table of ['content_chunks', 'page_versions', 'takes', 'timeline_entries']) await keyed(table, `SELECT 1 FROM ${table} WHERE page_id=$1`, [context.pageId]);
  await keyed('facts', 'SELECT 1 FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [src, slug]);
  await keyed('kept_pages', `SELECT 1 FROM kept_pages k WHERE ${keptAnywhereSql('k', '$1', '$2::text[]', '$3::bigint[]')}`, [src, [slug], context ? [context.pageId] : []]);
  await keyed('kept_page_rows', `SELECT 1 ${KEPT_FROM_PAGES_SQL}`, keptFromPagesParams(src, [slug], context ? [context.pageId] : []));
  const setAside = context ? await setAsideAccess(engine) : 'none';
  if (setAside === 'closed') stores.push({ store: SET_ASIDE, status: 'unverified', reason: 'permission_denied', removed: 0 });
  if (setAside === 'open') await keyed(SET_ASIDE, `SELECT 1 ${SET_ASIDE_OF_ERASED_SQL}`, [[context!.pageId]]);
  for (const table of ['take_proposals', 'open_loops']) await keyed(table, `SELECT 1 FROM ${table} WHERE source_id=$1 AND page_slug=$2`, [src, slug]);
  await keyed('core_edit_notices', 'SELECT 1 FROM core_edit_notices WHERE source_id=$1 AND slug=$2', [src, slug]);
  await keyed('page_aliases', 'SELECT 1 FROM page_aliases WHERE source_id=$1 AND slug=$2', [src, slug]);
  await keyed('slug_aliases', 'SELECT 1 FROM slug_aliases WHERE source_id=$1 AND canonical_slug=$2', [src, slug]);
  const edgeNames = (key: string) => `(starts_with(${key}, $2 || '|') OR right(${key}, length($2) + 1) = '|' || $2)`;
  await keyed('retrieval_event_pages', 'SELECT 1 FROM retrieval_event_pages WHERE source_id=$1 AND slug=$2', [src, slug]);
  await keyed('retrieval_event_links', `SELECT 1 FROM retrieval_event_links WHERE source_id=$1 AND (to_slug=$2 OR ${edgeNames('edge_key')})`, [src, slug]);
  for (const table of ['retrieval_feedback', 'retrieval_weights']) await keyed(table, `SELECT 1 FROM ${table} WHERE source_id=$1
    AND ((element_kind='page' AND element_key=$2) OR (element_kind='link' AND ${edgeNames('element_key')}))`, [src, slug]);
  await keyed('eval_candidates.retrieved_slugs', `SELECT 1 FROM eval_candidates WHERE $1 = ANY(source_ids) AND $2 = ANY(retrieved_slugs)
    AND NOT EXISTS (SELECT 1 FROM pages po WHERE po.slug = $2 AND po.source_id = ANY(eval_candidates.source_ids) AND po.source_id <> $1)`, [src, slug]);
  await keyed('context_volunteer_events', 'SELECT 1 FROM context_volunteer_events WHERE source_id=$1 AND slug=$2', [src, slug]);
  await keyed('mention_gazetteer_entries', 'SELECT 1 FROM mention_gazetteer_entries WHERE source_id=$1 AND target_slug=$2', [src, slug]);
  await keyed('files', 'SELECT 1 FROM files WHERE page_id IS NULL AND page_slug=$2 AND (source_id=$1 OR source_id IS NULL)', [src, slug]);
  // The purged page's holds: those bound to its id (whatever it was called), the unbound ones at its slug and any candidate-marked hold still naming it; a hold bound to another page that reused the name is not a residue.
  await keyed('write_gate_holds', `SELECT 1 FROM write_gate_holds h WHERE h.source_id=$1 AND ${holdResidueOfDeletedPageSql('h', '$3', '$2')}`, [src, slug, context?.pageId ?? null]);
  if (!await relationExists(engine, 'query_cache')) stores.push(missingCache('query_cache'));
  else await keyed('query_cache', 'SELECT 1 FROM query_cache WHERE $1::text IS NOT NULL', [src]);
  if (isPostgresEngine(engine)) {
    if (!await relationExists(engine, 'chunk_fts')) {
      stores.push(missingCache('chunk_fts'));
    } else {
      const access = await checkChunkFtsReadability(engine);
      if (access !== 'ok') {
        stores.push({ store: 'chunk_fts', status: 'unverified', reason: access, removed: 0 });
      } else {
        try {
          const result = await boundedCount(engine,
            // chunk-visibility-ok: purge receipt checks all chunk_fts rows regardless of body_generation so no staged or retired residue survives
            'SELECT 1 FROM chunk_fts WHERE ($3::int IS NOT NULL AND page_id = $3) OR (source_id = $1 AND slug = $2)',
            [src, slug, context?.pageId ?? null], deadline);
          const n = removed.content_chunks ?? 0;
          if ('unverified' in result) stores.push({ store: 'chunk_fts', status: 'unverified', reason: result.unverified, removed: n });
          else if (result.count) stores.push({ store: 'chunk_fts', status: 'incomplete', remaining: result.count, removed: n });
          else stores.push({ store: 'chunk_fts', status: n ? 'deleted' : 'not_present', removed: n });
        } catch (error) {
          if (getCode(error) === '42501') stores.push({ store: 'chunk_fts', status: 'unverified', reason: 'permission_denied', removed: 0 });
          else throw error;
        }
      }
    }
  }
  // The page's own segment texts, and unreferenced texts holding one of its claims (plain or as a fence cell stores it),
  // only: a text of another page holding the same words is that page's body, never a residue of this purge (an inline
  // page with no claims referenced none, so the inventory sweep below must not probe the table).
  const claimForms = context ? claimTextForms(context.segmentClaims ?? context.needles) : [];
  if (context && !context.segmentShas.length && !claimForms.length) stores.push({ store: 'page_segment_texts', status: 'not_present', removed: removed.page_segment_texts ?? 0 });
  if (context && (context.segmentShas.length || claimForms.length)) {
    const n = removed.page_segment_texts ?? 0;
    let remaining = 0, unverified: string | undefined;
    for (let at = 0; at === 0 || at < claimForms.length; at += CLAIM_FORMS_BATCH) {
      const result = await boundedCount(engine, `SELECT 1 FROM page_segment_texts t WHERE t.source_id=$1
        AND (t.sha256=ANY(SELECT decode(h,'hex') FROM unnest($2::text[]) AS h) OR EXISTS (SELECT 1 FROM unnest($3::text[]) AS n WHERE strpos(lower(convert_from(t.body,'UTF8')),n)>0))
        AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=t.source_id AND m.sha256=t.sha256) AND NOT ${stagingNeedsTextSql('t')}`,
      [src, at === 0 ? context.segmentShas : [], claimForms.slice(at, at + CLAIM_FORMS_BATCH)], deadline);
      if ('unverified' in result) { unverified = result.unverified; break; }
      remaining += result.count;
    }
    if (unverified) stores.push({ store: 'page_segment_texts', status: 'unverified', reason: unverified, removed: n });
    else if (remaining) stores.push({ store: 'page_segment_texts', status: 'incomplete', remaining, removed: n });
    else stores.push({ store: 'page_segment_texts', status: n ? 'deleted' : 'not_present', removed: n });
  }
  if (context) {
    const refs = context.factIds.map(String);
    for (const table of ['decide_review_queue', 'decide_review_proposals']) await keyed(table, `SELECT 1 FROM ${table} WHERE source_id=$1 AND (a_ref=ANY($2::text[]) OR b_ref=ANY($2::text[]))`, [src, refs]);
    await keyed('decide_proposals', 'SELECT 1 FROM decide_proposals WHERE source_id=$1 AND (new_fact_id=ANY($2::bigint[]) OR old_fact_id=ANY($2::bigint[]))', [src, context.factIds]);
    await keyed('trust_proposals', `SELECT 1 FROM trust_proposals WHERE source_id=$1 AND ((target_table='pages' AND target_id=$2) OR (related_table='pages' AND related_id=$2)
      OR (target_table='facts' AND target_id=ANY($3::bigint[])) OR (related_table='facts' AND related_id=ANY($3::bigint[])))`, [src, context.pageId, context.factIds]);
  }
  const reasons = context?.reasons ?? [];
  const textAt = (list: readonly string[], from: number) => list.flatMap((n, i) => ['intent', 'outcome', 'error_detail', 'error_message'].map(c => `strpos(lower(COALESCE(${c}::text,'')),$${from + i})>0`));
  const textChecks = textAt(needles, 4), reasonChecks = textAt(reasons, 4 + needles.length);
  await keyed('persistence_requests', `SELECT 1 FROM persistence_requests WHERE source_id=$1 AND request_id<>$3::uuid AND (
      (slug=$2 AND intent IS NOT NULL AND state IN ('committed','conflict','failed','cancelled'))${textChecks.length ? ` OR ${textChecks.join(' OR ')}` : ''}${reasonChecks.length ? ` OR (slug=$2 AND (${reasonChecks.join(' OR ')}))` : ''})`,
  [src, slug, input.requestId, ...needles.map(n => n.toLowerCase()), ...reasons.map(n => n.toLowerCase())]);
  if (context) {
    stores.push(...await ledgerReports(engine, src, context.ledgerClaims ?? needles, context.ledger, deadline));
    stores.push(await effectPayloadReport(engine, src, needles, deadline, removed.persistence_effects ?? 0, { slug, reasons }));
  }
  stores.push(...await sweptInventoryReports(engine, new Set(stores.map(s => s.store)), src, needles, removed, deadline, false));
  for (const entry of DELETION_INVENTORY) {
    if (entry.postgresOnly && !isPostgresEngine(engine)) continue;
    if (entry.class === 'out_of_scope' && entry.reason === 'probed_reported') stores.push(await probeInventoryStore(engine, entry, src, needles, deadline));
  }
  if (!context) stores.push({ store: 'source_prose', status: 'unverified', reason: 'prose_probe_unavailable',
    detail: 'The receipt was built by another process than the purge, so other pages were not searched for the purged page\'s claims.' });
  else if (needles.length) {
    // Page-text stores are judged source-wide as in the fact receipt: the purged page's rows are gone, so any claim
    // text left there is another page's prose (`out_of_scope: source_prose`, naming those pages).
    const lowered = needles.map(n => n.toLowerCase());
    const all = new Set<string>();
    let unverified: string | null = null;
    for (const store of ['pages', 'content_chunks', 'page_versions', 'timeline_entries'] as const) {
      const slugs = (await engine.listPageProseHits(store, src, lowered)).map(r => r.slug);
      if (store === 'pages' || store === 'page_versions') {
        const scan = await segmentedProse(engine, src, needles, deadline, store);
        if ('unverified' in scan) unverified = scan.unverified;
        else slugs.push(...new Set(scan.hits.map(hit => hit.slug)));
      }
      if (!slugs.length) continue;
      slugs.forEach(s => all.add(s));
      const at = stores.findIndex(s => s.store === store);
      const report: StoreReport = { store, status: 'out_of_scope', reason: 'source_prose', removed: removed[store] ?? 0, remaining: slugs.length, items: slugs,
        detail: 'The purged page\'s rows are gone; other pages still state one of its claims in their prose. Edit or purge them.' };
      if (at >= 0 && stores[at]!.status !== 'incomplete') stores[at] = report; else if (at < 0) stores.push(report);
    }
    stores.push(all.size ? { store: 'source_prose', status: 'out_of_scope', reason: 'source_prose', remaining: all.size, items: [...all].sort(),
      detail: 'Other pages still state a claim from the purged page in their prose; edit or purge them.' }
      : unverified ? { store: 'source_prose', status: 'unverified', reason: unverified } : { store: 'source_prose', status: 'not_present' });
  }
  const localPath = await engine.readPurgeReceiptSourcePath(src);
  const files = localPath ? (context?.paths ?? []).filter(p => !p.startsWith('/') && !p.includes('..')).map(p => join(localPath, p)) : [];
  const present = files.filter(f => existsSync(f)), tmp = files.map(f => `${f}.tmp`).filter(f => existsSync(f));
  for (const path of tmp) { try { unlinkSync(path); } catch { /* reported below */ } }
  const keptBlobs = input.filesKept?.stored ?? [];
  stores.push({ store: 'canonical_markdown', status: !files.length ? 'not_present' : present.length ? 'incomplete' : 'deleted', ...(present.length ? { remaining: present.length } : {}) },
    { store: 'fence_tmp_evidence', status: tmp.some(existsSync) ? 'incomplete' : tmp.length ? 'deleted' : 'not_present' },
    { store: 'file_blobs', status: input.blobsRemaining.length ? 'incomplete' : keptBlobs.length ? 'retained_inactive' : (removed.files ? 'deleted' : 'not_present'),
      ...(input.blobsRemaining.length || keptBlobs.length ? { items: [...input.blobsRemaining, ...keptBlobs] } : {}) });
  const tombstones = await engine.countPagePurgeTombstones(src, slug);
  const hiddenDerived = input.hiddenDerivedPages ?? null;
  if (hiddenDerived) {
    stores.push({
      store: 'hidden_derived_pages',
      status: 'retained_inactive',
      remaining: hiddenDerived.count,
      items: hiddenDerived.pages,
      detail: hiddenDerived.summary,
    });
  }
  const residuals: StoreReport[] = [];
  if (hiddenDerived) {
    residuals.push({
      store: 'hidden_derived_pages',
      status: 'retained_inactive',
      remaining: hiddenDerived.count,
      items: hiddenDerived.pages,
      detail: hiddenDerived.summary,
    });
  }
  if (localPath && context?.paths.length && needles.length) residuals.push(await gitResidualCommits(localPath, context.paths, needles[0]!));
  residuals.push(...outOfReach(engine).filter(r => !(r.store === 'git_history' && residuals.length)));
  residuals.push(...stores.filter(s => s.reason === 'source_prose' || s.reason === 'probed_reported'));
  const row = await engine.readDeletePageRequest(src, input.requestId), done = row && await purgeCompletion(engine, row, { stores });
  const next: string[] = [];
  if (hiddenDerived) {
    next.push(hiddenDerived.summary);
    for (const hp of hiddenDerived.pages.slice(0, 20)) {
      const label = hp.source_id === 'default' ? hp.slug : `${hp.source_id}:${hp.slug}`;
      next.push(`Hidden derived page ${label}: preview permanent delete with "${hp.delete_preview_command}" (then "${hp.delete_command}"), or preview restore with "${hp.restore_preview_command}" (then "${hp.restore_apply_command}").`);
    }
  }
  return { summary: 'Removed from live stores. Residuals below are copies purge cannot reach; this is not physical erasure.',
    ...(hiddenDerived ? { hidden_derived_pages: hiddenDerived } : {}),
    residuals, stores, page_tombstones: tombstones, ...done,
    next: [...next, ...done?.next ?? [], PAGE_PURGE_RECEIPT_NOTE],
    ...(engine.kind === 'postgres' ? { tell_user_to_run: { argv: ['psql', '-c', 'VACUUM (VERBOSE) pages, content_chunks, chunk_fts, page_versions, facts, takes, persistence_requests'],
      why: 'Deleted rows stay in Postgres table pages and WAL until VACUUM and WAL recycling; the operator runs it (gbrain does not on Postgres).' } } : {}) };
}

/** The purged text, supplied again; `keep` stores what its search found. */
interface GivenText { text: string; keep: boolean }

/**
 * Where a purged fact may still be read, searched now: what names its ids, and what the last search with the claim found
 * (`readPurgeCheck`). `given`, when the owner supplies the claim again, repeats that whole search and replaces its answer;
 * it must be the purged text (same fingerprint).
 */
async function openPlaces(engine: BrainEngine, row: Pick<WriteRequest, 'id' | 'source_id'>, purge: { fact_id: number; fact_ids?: number[]; fact_hash?: string; removed?: { facts?: number } }, given?: GivenText):
  Promise<Pick<PlaceSearch, 'places' | 'separate'>> {
  const kept = await readPurgeCheck(engine, row.id);
  const base = { sourceId: row.source_id, factIds: purge.fact_ids ?? [purge.fact_id], request: row.id, sweeps: [row.id], withheld: kept.withheld };
  if (!given) {
    const now = await searchPurgePlaces(engine, base);
    return { places: withKept(kept.quoted, now.places), separate: now.separate };
  }
  if (await readClaimFingerprint(engine.executeRaw.bind(engine), given.text) !== purge.fact_hash) {
    throw opError('invalid_params', 'The text given with --match is not the text this purge removed, so nothing was checked.', 'Pass the purged fact\'s whole text, word for word.');
  }
  const search = await searchPurgePlaces(engine, { ...base, claims: claimTexts(given.text) });
  // An older version recorded one id for a purge that removed several rows; what names the others cannot be looked for.
  if (!purge.fact_ids && Number(purge.removed?.facts ?? 0) !== 1) search.places.push(unchecked('every_place', 'other_fact_ids_not_recorded'));
  if (given.keep) await savePurgeCheck(engine, row.id, search);
  return search;
}

const FILES_LEFT_KEY = 'purge_page.files_left.', FILES_KEPT_KEY = 'purge_page.files_kept.';
/** The files of a purged page: `left` were attached and could not be deleted, `kept` stayed on purpose. */
interface PurgedFiles { left: string[]; kept: KeptFiles }
export async function savePurgedFiles(engine: BrainEngine, request: string, { left, kept }: PurgedFiles): Promise<void> {
  if (kept.stored.length || kept.folder.length) await engine.setConfig(`${FILES_KEPT_KEY}${request}`, JSON.stringify(kept));
  await engine.setConfig(`${FILES_LEFT_KEY}${request}`, JSON.stringify(left));
}
/**
 * What the purge recorded about its files; until it did (`tried`), all of them. A purge by a version that did not tell
 * attached files from others deletes none of them later. A path another page has since is that page's.
 */
export async function readPurgedFiles(engine: BrainEngine, request: string | null, purge: Partial<SortedFiles>): Promise<PurgedFiles & { tried: boolean; sorted: SortedFiles }> {
  const known = purge.blobs_kept !== undefined;
  const sorted = { blobs: known ? purge.blobs ?? [] : [], blobs_kept: purge.blobs_kept ?? purge.blobs ?? [], folder_files: purge.folder_files ?? [] };
  const all = [...sorted.blobs, ...sorted.blobs_kept, ...sorted.folder_files];
  if (!all.length) return { left: [], kept: { stored: [], folder: [] }, tried: true, sorted };
  const [left, kept] = request ? [await engine.readStoredConfigValue(`${FILES_LEFT_KEY}${request}`), await engine.readStoredConfigValue(`${FILES_KEPT_KEY}${request}`)] : [null, null];
  const tried = left !== null, used = new Set(await listFilesInUse(engine.executeRaw.bind(engine), all)), free = (paths: string[]) => paths.filter(path => !used.has(path));
  const stayed: KeptFiles = kept ? JSON.parse(kept) as KeptFiles : tried ? { stored: [], folder: [] } : { stored: sorted.blobs_kept, folder: sorted.folder_files, unchecked: true };
  return { left: free(tried ? JSON.parse(left) as string[] : sorted.blobs), kept: { ...stayed, stored: free(stayed.stored), folder: free(stayed.folder) }, tried, sorted };
}

/**
 * The page files a purge's mirror left alone, because each differs from its page, that still hold the claim: in a table
 * cell or a line of its own anywhere in the file, or in a facts or takes table that can't be read. So does each file this
 * machine can't read, because another machine owns the checkout or the file isn't where its page says.
 */
async function filesLeftHolding(engine: BrainEngine, row: Pick<WriteRequest, 'id' | 'source_id'>, factHashes: string[]): Promise<PageFile[]> {
  if (!factHashes.length) return [];
  // An effect records at most SKIPPED_TARGET_LIMIT pages it left alone; at that limit every target is checked.
  const left = await engine.executeRaw<{ slug: string; source_path: string | null; deleted: boolean }>(`SELECT DISTINCT p.slug, NULLIF(p.source_path,'') AS source_path, p.deleted_at IS NOT NULL AS deleted FROM persistence_effects e
      CROSS JOIN LATERAL (SELECT COALESCE(e.data->'skipped','[]'::jsonb)||COALESCE(e.data->'parked','[]'::jsonb) AS alone, jsonb_array_length(COALESCE(e.data->'skipped','[]'::jsonb))>=$2 AS cut) l
      CROSS JOIN LATERAL jsonb_array_elements(e.data->'targets') t JOIN pages p ON p.id=(t.value->>'page_id')::int
    WHERE e.request_id=$1::uuid AND e.kind='withdrawal-mirror'
      AND (l.cut OR l.alone @> jsonb_build_array(jsonb_build_object('slug',t.value->>'slug'))) ORDER BY 1`, [row.id, SKIPPED_TARGET_LIMIT]);
  if (!left.length) return [];
  const hostId = hostIdFor(engine), binding = await getWorktreeBinding(engine, row.source_id, hostId);
  const root = !binding ? await engine.readSourceLocalPath(row.source_id)
    : binding.owner_host_id === hostId && binding.local_path ? join(binding.local_path, binding.relative_path) : null;
  const name = (page: { slug: string; source_path: string | null }): PageFile => ({ slug: page.slug, path: page.source_path ?? `${page.slug}.md` });
  if (!root || !existsSync(root)) return left.map(name);
  const mode = await scannerSlugRootMode(engine, row.source_id, root);
  const holding: PageFile[] = [];
  for (const page of left) {
    const file = resolveSourceLocalFilePath(root, page.source_path, page.slug, mode) ?? slugPathFile(root, page.slug, mode);
    if (!existsSync(file)) { if (!page.deleted) holding.push(name(page)); continue; }
    const text = readFileSync(file, 'utf8'), takes = parseTakesFence(text);
    if (hasAmbiguousWithdrawalFence(text) || takes.warnings.length) { holding.push(name(page)); continue; }
    const cells = text.split('\n').flatMap(line => [line, line.replace(/^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+)?/, ''), ...(line.includes('|') ? parseRowCells(`|${line.trim().replace(/^\|/, '')}|`) ?? [] : [])])
      .map(cell => stripStrikethrough(cell.trim()).text);
    const claims = [...withdrawalFenceBlocks(text).flatMap(block => block.parsed.facts), ...takes.takes].map(entry => entry.claim);
    for (const batch of withdrawalMatchBatches([...new Set([...cells, ...claims])].filter(Boolean))) {
      if (!(await engine.executeRaw('SELECT 1 FROM unnest($1::text[]) AS claim WHERE gbrain_fact_fingerprint(claim)=ANY($2::text[]) LIMIT 1', [batch, factHashes])).length) continue;
      holding.push(name(page));
      break;
    }
  }
  return holding;
}

/**
 * DX-12: `committed` once the transaction committed and effects are pending,
 * `complete` once every effect committed and no swept store reported a
 * residual, `incomplete` when an effect failed or parked or a swept store
 * still holds the claim. Out-of-reach residuals never make it incomplete.
 * A page file the mirror left alone (`held_files`) that still holds the claim makes it incomplete too.
 * No purge of a fact or a page is `complete`: `fact_deleted` and `page_deleted` answer for the row, and `text_elsewhere` stays
 * `incomplete` because GBrain cannot prove that no copy of the text is left. What is left in the page folder is named, and so
 * is what could not be read there.
 * `incomplete_reason` tells what can help.
 */
export async function purgeCompletion(engine: BrainEngine, row: Pick<WriteRequest, 'id' | 'request_id' | 'state' | 'source_id' | 'outcome'>,
  receipt?: Pick<PurgeReceipt, 'stores'> & Partial<Pick<PurgeReceipt, 'places' | 'separate_facts'>>, given?: GivenText):
  Promise<{ completion: PurgeCompletion; effects: Array<{ kind: string; state: string; error_code: string | null }>; exit_code: number; fingerprint_probe?: Record<string, number>;
    fact_deleted?: boolean; page_deleted?: true; text_elsewhere?: 'incomplete'; incomplete_reason?: PurgeIncompleteReason;
    derivation_sweep?: DerivationSweepState; derivation_sweep_reason?: DerivationStallReason | DerivationPendingReason; waiting?: { pages: string[]; git: boolean; worker: boolean }; last_commit?: string[]; staged?: string[]; not_checked?: string[]; held_files?: string[]; kept_files?: string[]; places?: PurgePlace[]; separate_facts?: SeparateFact[]; message?: string; next?: string[] }> {
  if (row.state !== 'committed') return { completion: 'incomplete', effects: [], exit_code: 75 };
  const purge = (row.outcome as { status?: string; slug?: string; purge?: Partial<SortedFiles> & { files?: string[]; fact_id?: number; fact_ids?: number[]; fact_hash?: string; subject?: string; visibility?: string; labels?: string[]; added_labels?: string[]; removed?: { facts?: number } } } | null)?.purge;
  const factPurge = purge?.fact_id !== undefined ? { ...purge, fact_id: purge.fact_id } : null;
  const { places, separate } = !factPurge ? { places: [], separate: [] } : receipt ? { places: receipt.places ?? [], separate: receipt.separate_facts ?? [] } : await openPlaces(engine, row, factPurge, given);
  const pagePurge = !factPurge && row.outcome?.status === 'purged';
  const effects = await engine.listPurgeEffects(row.id);
  const work = pagePurge || effects.some(e => e.state !== 'committed') ? await readQueuedPurgeWork(engine.executeRaw.bind(engine), row.id, RESIDENT_CONSUMER_KINDS, CONSUMER_LIVE_MS) : null;
  const pending = effects.some(e => e.state !== 'committed') || pagePurge && work?.git === true;
  let fingerprint: Record<string, number> | undefined;
  if (purge?.fact_hash) {
    fingerprint = await engine.countPurgeFingerprintResidue(row.source_id, purge.fact_hash, purge.subject ?? '*', purge.labels ? undefined : purge.visibility);
  }
  const failed = effects.some(e => e.state === 'failed' || e.parked);
  const sweep = await derivationPurgeState(engine, row.id);
  const residue = fingerprint && (fingerprint.facts || fingerprint.takes);
  const sweptResidual = sweep || receipt?.stores.some(s => s.status === 'incomplete' && !(pagePurge && ['canonical_markdown', 'file_blobs'].includes(s.store))) || residue;
  const cutShort = places.some(p => p.status === 'unchecked' && ['time_limit', 'search_failed', SEARCH_DID_NOT_FINISH].includes(p.reason!));
  const finish = `gbrain forget --purge --status --request-id ${row.request_id} --continue`, again = finish.slice(0, -' --continue'.length);
  const withheld = factPurge ? (await readPurgeCheck(engine, row.id)).withheld ?? [] : [];
  const queued = pending && !failed ? work : null;
  // A PGLite brain records no processes: the resident one has it open, and gives this answer.
  if (queued && RESIDENT_CONSUMER_KINDS.includes(claimOwnerKind()) && persistenceConsumerConfig(engine)) queued.worker = true;
  // The page's own files, and those of the pages this purge rewrote.
  const own = pagePurge ? await readFolderCopies(engine, row.source_id, (purge?.files?.length ? purge.files : [`${row.outcome?.slug}.md`]).map(path => ({ slug: String(row.outcome?.slug), path }))) : null;
  const hashes = pagePurge ? await listPurgedFactHashes(engine.executeRaw.bind(engine), row.id) : factPurge?.fact_hash ? [factPurge.fact_hash] : [];
  const rewritten = factPurge || pagePurge ? await rewrittenFileCopies(engine, row.id, row.source_id, { hashes, visibility: factPurge?.labels ? undefined : factPurge?.visibility, subject: factPurge?.subject, added: factPurge?.added_labels }) : null;
  const both = [own, rewritten].filter(c => c !== null), stored = pagePurge ? await readPurgedFiles(engine, row.id, purge ?? {}) : null, attached = stored?.left ?? [];
  const keptFiles = stored?.kept ?? { stored: [], folder: [] }, keptText = describeKeptFiles(keptFiles);
  const present = own?.present ?? [], staged = both.flatMap(c => c.staged), committed = both.flatMap(c => c.committed), unread = [...new Set(both.flatMap(c => c.unread).map(u => `${shownName(u.path, withheld)} (${u.said})`))];
  const names = (list: string[]) => `${list.slice(0, 20).map(name => shownName(name, withheld)).join(', ')}${list.length > 20 ? ` and ${list.length - 20} more` : ''}`, paths = (list: PageFile[]) => names(list.map(f => f.path));
  const held = await filesLeftHolding(engine, row, hashes), differs = new Set(held.map(f => f.slug));
  const failures = effects.filter(e => e.state === 'failed' || e.parked), gitBlocked = both.some(c => !c.gitReadable) && failures.every(e => e.error_code === 'git_unavailable');
  // The purge command and --status do not have the text, so repeating them cannot finish its search; --match can.
  const temporary = failed && !gitBlocked || sweptResidual || cutShort && given !== undefined || pending && !failed && held.length > 0;
  const reason: PurgeIncompleteReason = temporary ? 'temporary' : present.length || held.length ? 'page_file_present' : attached.length ? 'attached_file_present' : keptFiles.stored.length ? 'stored_file_kept' : staged.length || committed.length ? 'last_commit_not_updated' : unread.length ? 'page_folder_not_checked'
    : cutShort ? 'search_cut_short' : 'text_removal_not_supported';
  const completion: PurgeCompletion = !factPurge && !pagePurge && !failed && !sweptResidual && !pending ? 'complete' : pending && !failed && !sweptResidual && !held.length ? 'committed' : 'incomplete';
  const open = factPurge ? describePlaces(places, { again, source: row.source_id, separate }) : null;
  const waiting = queued && (factPurge || pagePurge) ? { ...queued, pages: queued.pages.map(slug => shownName(slug, withheld)) } : null;
  const it = factPurge ? 'it' : 'what the page stated', hidden = (list: string[]) => list.some(name => shownName(name, withheld) !== name);
  const left = [...(present.length ? [`Its file is still at ${paths(present)} in the page folder, and gbrain has no page for it.`] : []),
    ...(attached.length ? [`When the page was purged, GBrain could not confirm that its attached files are deleted from the file storage: ${names(attached)}. It has not looked again.`] : []), ...keptText.said,
    ...(waiting?.pages.length ? [`Until queued work has run, ${factPurge ? 'it' : 'what it stated'} can still be read in the file of ${names(queued!.pages)}.`] : []),
    ...(held.length ? [`${factPurge ? 'It' : 'What the page stated'} is still in ${paths(held)}, or this machine can't check: the file differs from its page, so GBrain left it alone.`] : []),
    ...(staged.length ? [`Git still has ${it} staged in ${paths(staged)}, so your next commit would hold it.`] : []),
    ...(committed.length ? [`The last commit of the page folder still has ${it} in ${paths(committed)}, until the change is committed.`] : []),
    ...(unread.length ? [`GBrain could not check ${unread.join('; ')}.`] : [])].join(' ');
  // A name that states the fact is not printed, so its command is not either.
  // Committing a file that still has the text would keep it.
  const toCommit = [...staged, ...committed].filter(f => !differs.has(f.slug));
  const commands = held.length || [...staged, ...committed].length > 20 || hidden([...both.flatMap(c => c.folder ?? []), ...[...staged, ...committed].flatMap(f => [f.path, f.slug])]) ? [] : both.flatMap(c => c.commands);
  const next = [...(attached.length ? [`Check the file storage of this brain yourself and delete those files there, unless another page uses them: ${removeCommand(attached)}. GBrain does not delete them later; they stay listed here.`] : []), ...keptText.next, ...(present.length ? [`Delete ${paths(present)} in the page folder if it is the purged page's file.`] : []),
    ...(queued ? [queued.worker ? `A running gbrain process does the queued work, usually within a minute. To check, run ${again}. To finish it now, run ${finish}.` : `No running gbrain process does the queued work. To finish it, run ${finish}.`] : []),
    ...(failed ? [`A step of this purge failed (${failures.map(e => `${e.kind}: ${e.error_code ?? 'no code'}`).join(', ')}). ${gitBlocked ? `Trying again helps only once Git can read the page folder; then run ${finish}.` : `To try it again, run ${finish}.`}`] : []),
    ...(held.length ? [`Take the text out of ${paths(held)} by hand, or preview the repair with gbrain repair file-drift --source ${row.source_id}. Then run ${again} on the machine that holds the files.`] : []),
    ...(toCommit.length && !queued && !(failed && !gitBlocked) ? [`Commit the changed file of ${names(toCommit.map(f => f.slug))} in the page folder. GBrain commits page files itself only where Git durability is on. Older commits keep the text.${commands.length ? ` To do it, run: ${commands.join(' && ')}` : ''}`] : []),
    ...(unread.length && !queued ? [`Once GBrain can read what it could not check, run ${again} to check it.`] : []), ...open?.next ?? [], ...(sweep ? [sweepNext(sweep, row.request_id)] : [])];
  const certain = temporary || completion === 'committed' ? '' : ', and trying again does not change it';
  return { completion, effects: effects.map(({ kind, state, error_code }) => ({ kind, state, error_code })),
    exit_code: completion === 'complete' ? 0 : completion === 'committed' ? PENDING_WRITE_EXIT_CODE : temporary ? 75 : PURGE_UNPROVEN_EXIT_CODE, ...(fingerprint ? { fingerprint_probe: fingerprint } : {}),
    ...(factPurge || pagePurge ? { ...(factPurge ? { fact_deleted: !residue } : { page_deleted: true }), text_elsewhere: 'incomplete' as const, ...(completion === 'incomplete' ? { incomplete_reason: reason } : {}), ...(waiting ? { waiting } : {}),
      ...(committed.length ? { last_commit: committed.map(f => shownName(f.slug, withheld)) } : {}), ...(staged.length ? { staged: staged.map(f => shownName(f.slug, withheld)) } : {}), ...(unread.length ? { not_checked: unread } : {}), ...(held.length ? { held_files: held.map(f => shownName(f.path, withheld)) } : {}),
      ...(keptFiles.stored.length ? { kept_files: keptFiles.stored } : {}) } : {}),
    ...(open ? { places, separate_facts: separate,
      message: `${residue ? 'A copy of the fact is still stored.' : left ? `The fact is deleted from the database. ${left}` : 'The fact is deleted.'} This is a targeted deletion, not a full erasure: GBrain cannot yet prove that its text is gone everywhere else, so that part stays incomplete${certain && cutShort ? '. The search for other copies stopped before its end, and only a search with the purged text can finish it' : certain}. ${open.message}` } : {}),
    ...(pagePurge ? { message: `The page is deleted from the database. ${left || !own?.folder ? left && `${left} ` : 'Nothing of it is left in its file, in what is staged in Git or in the last commit. '}This is a targeted deletion, not a full erasure: GBrain cannot prove that its text is gone from other pages, older commits, backups and other copies, so that part stays incomplete${certain}.` } : {}),
    ...(sweep ? { derivation_sweep: sweep.state, ...(sweep.reason ? { derivation_sweep_reason: sweep.reason } : {}) } : {}), ...(next.length ? { next } : {}) };
}

function sweepNext(sweep: NonNullable<Awaited<ReturnType<typeof derivationPurgeState>>>, requestId: string): string {
  const again = `gbrain forget --purge --status --request-id ${requestId} --continue`;
  if (sweep.reason === 'scope_lock_busy') return `The sweep of stored derivation results has walked to its end, but a write in the source that brings stored results into its scope (an import, sync or page edit) is still open and held the source's scope lock past the sweep's wait (derivation_sweep: pending, scope_lock_busy). Let that write finish, then continue the sweep with ${again}.`;
  if (sweep.state === 'pending') return `Stored derivation results are still being swept for the claim (derivation_sweep: pending). Continue the sweep with ${again} until the answer has no derivation_sweep.`;
  if (sweep.reason === 'paid_row_unreadable') return `The sweep of stored derivation results stopped on a paid result (synopsis or conversation facts) it could not read within its statement budget (derivation_sweep: stalled, paid_row_unreadable); paid results are never deleted unread, and other sweeps go on. Retry it with ${again}; if it stalls again, report it with the output of gbrain doctor --json.`;
  return `The sweep of stored derivation results stopped on a result it could not read or delete within its statement budget (derivation_sweep: stalled); other sweeps go on. Retry it with ${again}; if it stalls again, report it with the output of gbrain doctor --json.`;
}
