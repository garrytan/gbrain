/**
 * #5575 write gate persistence: verdict receipts (`write_gate_receipts`) and
 * the holding table for quarantined facts and takes (`write_gate_holds`),
 * DDL in `write-gate-schema.ts`.
 *
 * A hold remembers its page's permanent id (`page_id`), so renaming the page
 * cannot lift it; a hold recorded before any page took its slug stays unbound
 * and matches by slug until a page is created there (engine-sql/hold-binding.ts
 * binds it). The readers and sweeps share `write-gate-binding.ts`.
 *
 * Writers record inside their publication transaction (pass the `tx`), so a
 * rolled-back write leaves no orphan receipt. Only flag and quarantine
 * verdicts are recorded; `allow` and `reject` write nothing here. Owner
 * review (`gbrain trust release|drop`, `gbrain quarantine list`) reads and
 * decides holds through the list/release/drop functions; releasing a hold
 * returns its payload so the confirm path can publish it at `user_confirmed`
 * in the same transaction.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from './engine.ts';
import { noteBelief } from './belief/ledger.ts';
import {
  assessFactForGate, assessTakeForGate, normalizeForGate,
  type GateFactRow, type GateTakeRow, type WriteGateAssessment, type WriteGateConfig, type WriteGateInput, type WriteGateOrigin, type WriteGateReasonFamily,
} from './write-gate.ts';

type Exec = Pick<BrainEngine, 'executeRaw'>;

export type WriteGateTargetTable = 'pages' | 'facts' | 'takes' | 'timeline_entries' | 'write_gate_holds';
export type WriteGateHoldKind = 'fact' | 'take';
export type WriteGateHoldStatus = 'held' | 'released' | 'dropped';

/** Receipts not seen again for this long are pruned. */
export const WRITE_GATE_RECEIPT_RETENTION_DAYS = 365;

const RECORDED: ReadonlySet<string> = new Set(['flag', 'quarantine']);
const recorded = (a: WriteGateAssessment): a is WriteGateAssessment & { contentHash: string } => RECORDED.has(a.verdict) && a.contentHash !== null;

function reasonList(a: WriteGateAssessment): string[] {
  return [...new Set(a.hits.map(h => `${h.field}:${h.pattern}`))];
}

const RECEIPT_COLUMNS = 'target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families, reasons, detector_error, request_id';
const RECEIPT_UPSERT_BASE = `ON CONFLICT (target_table, target_id, content_hash, detector_version) DO UPDATE
  SET last_seen_at = now(), verdict = EXCLUDED.verdict, tier = EXCLUDED.tier, reason_families = EXCLUDED.reason_families,
      reasons = EXCLUDED.reasons, detector_error = EXCLUDED.detector_error, request_id = COALESCE(EXCLUDED.request_id, write_gate_receipts.request_id)`;
const RECEIPT_UPSERT_LEGACY = `${RECEIPT_UPSERT_BASE}
  RETURNING id::text AS id`;
const RECEIPT_UPSERT = `${RECEIPT_UPSERT_BASE},
      acknowledged_at = CASE WHEN write_gate_receipts.verdict IS DISTINCT FROM EXCLUDED.verdict
        OR write_gate_receipts.reason_families IS DISTINCT FROM EXCLUDED.reason_families
        OR write_gate_receipts.tier IS DISTINCT FROM EXCLUDED.tier
        OR write_gate_receipts.detector_error IS DISTINCT FROM EXCLUDED.detector_error THEN NULL ELSE write_gate_receipts.acknowledged_at END,
      acknowledged_by = CASE WHEN write_gate_receipts.verdict IS DISTINCT FROM EXCLUDED.verdict
        OR write_gate_receipts.reason_families IS DISTINCT FROM EXCLUDED.reason_families
        OR write_gate_receipts.tier IS DISTINCT FROM EXCLUDED.tier
        OR write_gate_receipts.detector_error IS DISTINCT FROM EXCLUDED.detector_error THEN NULL ELSE write_gate_receipts.acknowledged_by END,
      acknowledged_revision = CASE WHEN write_gate_receipts.verdict IS DISTINCT FROM EXCLUDED.verdict
        OR write_gate_receipts.reason_families IS DISTINCT FROM EXCLUDED.reason_families
        OR write_gate_receipts.tier IS DISTINCT FROM EXCLUDED.tier
        OR write_gate_receipts.detector_error IS DISTINCT FROM EXCLUDED.detector_error THEN NULL ELSE write_gate_receipts.acknowledged_revision END
  RETURNING id::text AS id`;

/** Probe whether write_gate_receipts carries the v356 acknowledgment columns along the active search_path. */
export async function hasReceiptAckColumns(engine: Exec): Promise<boolean> {
  const rows = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_catalog.pg_attribute
      WHERE attrelid = pg_catalog.to_regclass('write_gate_receipts')
        AND attname IN ('acknowledged_at', 'acknowledged_by', 'acknowledged_revision')
        AND NOT attisdropped`,
  );
  return Number(rows[0]?.n ?? 0) === 3;
}

async function receiptUpsertSql(tx: Exec): Promise<string> {
  return (await hasReceiptAckColumns(tx)) ? RECEIPT_UPSERT : RECEIPT_UPSERT_LEGACY;
}

function receiptParams(a: WriteGateAssessment, requestId: string | null | undefined): unknown[] {
  return [a.contentHash, a.tier, a.detectorVersion, a.verdict, a.families, reasonList(a), a.detectorError, requestId ?? null];
}

/** Record a flag or quarantine verdict on a persisted row; returns the receipt id (null for allow/reject). */
export async function recordWriteGateReceipt(tx: Exec, input: {
  targetTable: WriteGateTargetTable; targetId: string | number; sourceId?: string | null; assessment: WriteGateAssessment; requestId?: string | null;
}): Promise<number | null> {
  if (!recorded(input.assessment)) return null;
  const upsert = await receiptUpsertSql(tx);
  const rows = await tx.executeRaw<{ id: string }>(
    `INSERT INTO write_gate_receipts (${RECEIPT_COLUMNS})
     VALUES ($9, $10, $11, $1, $2, $3, $4, $5::text[], $6::text[], $7, $8) ${upsert}`,
    [...receiptParams(input.assessment, input.requestId), input.targetTable, String(input.targetId), input.sourceId ?? null]);
  return rows[0] ? Number(rows[0].id) : null;
}

/** Record a page verdict, resolving the live page id by (source_id, slug) inside the caller's transaction. */
export async function recordPageGateReceipt(tx: Exec, input: {
  slug: string; sourceId: string; assessment: WriteGateAssessment; requestId?: string | null;
}): Promise<number | null> {
  if (!recorded(input.assessment)) return null;
  const upsert = await receiptUpsertSql(tx);
  const rows = await tx.executeRaw<{ id: string }>(
    `INSERT INTO write_gate_receipts (${RECEIPT_COLUMNS})
     SELECT 'pages', p.id::text, p.source_id, $1, $2, $3, $4, $5::text[], $6::text[], $7, $8
       FROM pages p WHERE p.source_id = $9 AND p.slug = $10 AND p.deleted_at IS NULL
     ${upsert}`,
    [...receiptParams(input.assessment, input.requestId), input.sourceId, input.slug]);
  return rows[0] ? Number(rows[0].id) : null;
}

/**
 * ENG-11 (L1b contract): a page rewrite the gate assessed again replaces the
 * verdict of the content it replaced, so receipts on the page for any other
 * content hash are removed (an allowed benign rewrite stops being suppressed).
 */
export async function clearStalePageGateReceipts(tx: Exec, input: { slug: string; sourceId: string; contentHash: string | null }): Promise<void> {
  await tx.executeRaw(`DELETE FROM write_gate_receipts r USING pages p
    WHERE r.target_table = 'pages' AND r.target_id = p.id::text AND p.source_id = $1 AND p.slug = $2 AND r.content_hash IS DISTINCT FROM $3`,
  [input.sourceId, input.slug, input.contentHash]);
}

/** Dedupe key for a held row: its kind plus the normalized text of every gated field. */
export function holdFingerprint(kind: WriteGateHoldKind, texts: ReadonlyArray<string | null | undefined>): string {
  return createHash('sha256').update(`${kind}\u0000${texts.map(t => normalizeForGate(t ?? '').toLowerCase().replace(/\s+/g, ' ').trim()).join('\u0001')}`).digest('hex');
}

export interface WriteGateHoldInput {
  kind: WriteGateHoldKind;
  sourceId: string;
  /** The page the row would have landed on ('' when not page-bound). */
  slug?: string | null;
  /**
   * The permanent id of that page, when the producer already read it before gating. The hold is bound to this page
   * whatever it is called by the time the hold is written; when the page no longer exists, or the producer holds no
   * page, the page at (sourceId, slug) is looked up inside the same INSERT, and with no page there the hold stays
   * unbound and matches by slug until a page is created.
   */
  pageId?: number | null;
  /** The row exactly as the writer would have inserted it. */
  payload: Record<string, unknown>;
  /** Gated text fields of the row, for the dedupe fingerprint. */
  texts: ReadonlyArray<string | null | undefined>;
  assessment: WriteGateAssessment;
  origin?: WriteGateOrigin | null;
  requestId?: string | null;
}

const HOLD_COLUMNS = 'kind, source_id, slug, fingerprint, detector_version, tier, reason_families, reasons, detector_error, payload, write_origin, request_id, page_id';
// $1..$12 are the hold's own values; every variant selects them with the page id (or NULL) as the last column.
const HOLD_VALUES = '$1::text, $2::text, $3::text, $4::text, $5::integer, $6::text, $7::text[], $8::text[], $9::boolean, $10::text::jsonb, $11::text::jsonb, $12::text';
const HOLD_REOPEN = `DO UPDATE
       SET status = 'held', decided_at = NULL, decided_by = NULL, last_seen_at = now(), seen_count = write_gate_holds.seen_count + 1,
           slug = EXCLUDED.slug, tier = EXCLUDED.tier, reason_families = EXCLUDED.reason_families, reasons = EXCLUDED.reasons, payload = EXCLUDED.payload,
           write_origin = EXCLUDED.write_origin, request_id = COALESCE(EXCLUDED.request_id, write_gate_holds.request_id)
     RETURNING id::text AS id`;
// A reopened hold takes the slug with the payload (the payload names the page by the slug it was gated under, and a release rebases that name
// to the bound page's current one only while the two agree). The two dedupe keys are disjoint (write-gate-schema.ts): each statement names the index of the kind of hold it writes.
const BOUND_KEY = 'ON CONFLICT (source_id, page_id, fingerprint, detector_version) WHERE page_id IS NOT NULL';
const UNBOUND_KEY = 'ON CONFLICT (source_id, slug, fingerprint, detector_version) WHERE page_id IS NULL AND page_candidates IS NULL';

/**
 * Hold a quarantined fact or take instead of inserting it, plus its receipt.
 * The same content arriving again for the same page (bound hold) or the same
 * slug (unbound hold), with the same fingerprint and detector version,
 * re-opens the existing hold rather than adding a row. The page is the id the
 * producer passed, else the page at (source, slug) found inside the INSERT, so
 * no page lock is taken.
 */
export async function recordWriteGateHold(tx: Exec, input: WriteGateHoldInput): Promise<{ holdId: number; receiptId: number | null }> {
  const a = input.assessment;
  const fingerprint = holdFingerprint(input.kind, input.texts);
  const slug = input.slug ?? '';
  const values = [input.kind, input.sourceId, slug, fingerprint, a.detectorVersion, a.tier, a.families, reasonList(a),
    a.detectorError, JSON.stringify(input.payload), input.origin ? JSON.stringify(input.origin) : null, input.requestId ?? null];
  const bound = (page: string, extra: unknown[]) => tx.executeRaw<{ id: string }>(
    `INSERT INTO write_gate_holds (${HOLD_COLUMNS}) SELECT ${HOLD_VALUES}, p.id FROM pages p WHERE ${page} ${BOUND_KEY} ${HOLD_REOPEN}`, [...values, ...extra]);
  let rows: Array<{ id: string }> = [];
  if (input.pageId != null) rows = await bound('p.id = $13::bigint AND p.source_id = $2', [input.pageId]);
  if (!rows.length && slug !== '') rows = await bound('p.source_id = $2 AND p.slug = $3', []);
  if (!rows.length) {
    rows = await tx.executeRaw<{ id: string }>(`INSERT INTO write_gate_holds (${HOLD_COLUMNS}) VALUES (${HOLD_VALUES}, NULL) ${UNBOUND_KEY} ${HOLD_REOPEN}`, values);
  }
  const holdId = Number(rows[0]!.id);
  noteBelief({ kind: 'held', holdKind: input.kind, fingerprint, holdId, slug, tier: a.tier, valueHash: fingerprint });
  const receiptId = await recordWriteGateReceipt(tx, { targetTable: 'write_gate_holds', targetId: holdId, sourceId: input.sourceId, assessment: { ...a, verdict: 'quarantine' }, requestId: input.requestId });
  return { holdId, receiptId };
}

export interface WriteGateHold {
  id: number;
  ref: string;
  kind: WriteGateHoldKind;
  source_id: string;
  slug: string;
  /** The page's permanent id; null for a hold no page was tied to (it matches by slug, or by `page_candidates`). */
  page_id: number | null;
  /** Pages an upgrade could not choose between; the hold is held for each. Null for every hold a writer recorded. */
  page_candidates: number[] | null;
  tier: string;
  detector_version: number;
  detector_error: boolean;
  reason_families: WriteGateReasonFamily[];
  reasons: string[];
  payload: Record<string, unknown>;
  write_origin: WriteGateOrigin | null;
  request_id: string | null;
  status: WriteGateHoldStatus;
  seen_count: number;
  created_at: string;
  last_seen_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

const ISO = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
const HOLD_SELECT = `SELECT id::text AS id, kind, source_id, slug, page_id::text AS page_id, page_candidates::text[] AS page_candidates, tier, detector_version, detector_error, reason_families, reasons, payload, write_origin,
  request_id, status, seen_count, ${ISO('created_at')} AS created_at, ${ISO('last_seen_at')} AS last_seen_at, ${ISO('decided_at')} AS decided_at, decided_by
  FROM write_gate_holds`;

type HoldRow = Omit<WriteGateHold, 'id' | 'ref' | 'payload' | 'write_origin' | 'page_id' | 'page_candidates'> & { id: string; payload: unknown; write_origin: unknown;
  page_id: string | null; page_candidates: string[] | null };

function jsonObject(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

function toHold(row: HoldRow): WriteGateHold {
  const id = Number(row.id);
  return {
    ...row, id, ref: `h${id}`, page_id: row.page_id === null ? null : Number(row.page_id), page_candidates: row.page_candidates?.map(Number) ?? null, detector_version: Number(row.detector_version), seen_count: Number(row.seen_count),
    payload: jsonObject(row.payload) ?? {}, write_origin: jsonObject(row.write_origin) as WriteGateOrigin | null,
  };
}

/** `h12` (or `12`) -> 12; null when the ref is not a hold ref. */
export function parseHoldRef(ref: string): number | null {
  const m = /^h?(\d{1,18})$/.exec(ref.trim());
  return m ? Number(m[1]) : null;
}

export interface ListWriteGateHoldsOpts {
  status?: WriteGateHoldStatus | 'all';
  kind?: WriteGateHoldKind;
  sourceId?: string;
  sourceIds?: string[];
  /** Keyset: only holds with id below this (newest first). */
  beforeId?: number;
  limit?: number;
}

/** Holds, newest first; default status `held`, limit 200. */
export async function listWriteGateHolds(engine: Exec, opts: ListWriteGateHoldsOpts = {}): Promise<WriteGateHold[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const status = opts.status ?? 'held';
  if (status !== 'all') where.push(`status = ${bind(status)}`);
  if (opts.kind) where.push(`kind = ${bind(opts.kind)}`);
  if (opts.sourceIds?.length) where.push(`source_id = ANY(${bind(opts.sourceIds)}::text[])`);
  else if (opts.sourceId) where.push(`source_id = ${bind(opts.sourceId)}`);
  if (opts.beforeId !== undefined) where.push(`id < ${bind(opts.beforeId)}`);
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
  const rows = await engine.executeRaw<HoldRow>(
    `${HOLD_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ${bind(limit)}`, params);
  return rows.map(toHold);
}

export async function getWriteGateHold(engine: Exec, id: number): Promise<WriteGateHold | null> {
  const rows = await engine.executeRaw<HoldRow>(`${HOLD_SELECT} WHERE id = $1`, [id]);
  return rows[0] ? toHold(rows[0]) : null;
}

async function decideHold(tx: Exec, id: number, status: Exclude<WriteGateHoldStatus, 'held'>, decidedBy: string): Promise<WriteGateHold | null> {
  const rows = await tx.executeRaw<{ id: string }>(
    `UPDATE write_gate_holds SET status = $2, decided_at = now(), decided_by = $3 WHERE id = $1 AND status = 'held' RETURNING id::text AS id`,
    [id, status, decidedBy]);
  return rows[0] ? getWriteGateHold(tx, id) : null;
}

/**
 * Mark a held row released and return it (payload included) so the caller's
 * confirm path publishes it at `user_confirmed` in the same transaction. Null
 * when the hold does not exist or was already decided. Authorization (TTY
 * confirmation or `memory_confirm`, CEO-9) is the caller's job.
 */
export function releaseWriteGateHold(tx: Exec, id: number, decidedBy: string): Promise<WriteGateHold | null> {
  return decideHold(tx, id, 'released', decidedBy);
}

/** Mark a held row dropped (kept as a decided record, payload included). Null when not held. */
export function dropWriteGateHold(tx: Exec, id: number, decidedBy: string): Promise<WriteGateHold | null> {
  return decideHold(tx, id, 'dropped', decidedBy);
}

/**
 * Delete receipts not seen for `olderThanDays` (default 365).
 * Never deletes receipts still needed for:
 *  - pending holds (`write_gate_holds.status = 'held'`),
 *  - live low-tier pages, facts, takes, or timeline entries (which need their
 *    receipt for active review items, proactive suppression under `suppress`,
 *    and revision-bound acknowledgment verification).
 */
const RECEIPT_PRUNE_EVIDENCE = ['write_gate_receipts', 'write_gate_holds', 'pages', 'facts', 'takes', 'timeline_entries'] as const;

export async function pruneWriteGateReceipts(
  engine: Exec & Partial<Pick<BrainEngine, 'transaction'>>,
  olderThanDays = WRITE_GATE_RECEIPT_RETENTION_DAYS,
): Promise<number> {
  // Mirror write-gate-recheck.ts: never prune when row-level security could hide surviving low-tier rows or holds.
  const hidden = await engine.executeRaw<{ rel: string }>(
    `SELECT t.rel FROM unnest($1::text[]) WITH ORDINALITY AS t(rel, n)
      WHERE pg_catalog.to_regclass(t.rel) IS NOT NULL AND pg_catalog.row_security_active(pg_catalog.to_regclass(t.rel))
      ORDER BY t.n`,
    [[...RECEIPT_PRUNE_EVIDENCE]],
  );
  if (hidden.length > 0) return 0;
  const lowTiers = "'agent_written','unknown','external_untrusted'";
  const targetBigint = "CASE WHEN r.target_id ~ '^[0-9]{1,18}$' THEN r.target_id::bigint END";
  const deleteSql = `WITH deleted AS (
       DELETE FROM write_gate_receipts r
        WHERE r.last_seen_at < now() - make_interval(days => $1)
          AND NOT (r.target_table = 'write_gate_holds' AND EXISTS (SELECT 1 FROM write_gate_holds h WHERE h.id = ${targetBigint} AND h.status = 'held'))
          AND NOT (r.target_table = 'pages' AND EXISTS (SELECT 1 FROM pages p WHERE p.id = ${targetBigint} AND p.trust_tier IN (${lowTiers})))
          AND NOT (r.target_table = 'facts' AND EXISTS (SELECT 1 FROM facts f WHERE f.id = ${targetBigint} AND f.trust_tier IN (${lowTiers})))
          AND NOT (r.target_table = 'takes' AND EXISTS (SELECT 1 FROM takes t WHERE t.id = ${targetBigint} AND t.trust_tier IN (${lowTiers})))
          AND NOT (r.target_table = 'timeline_entries' AND EXISTS (SELECT 1 FROM timeline_entries te JOIN pages p ON p.id = te.page_id WHERE te.id = ${targetBigint} AND te.trust_tier IN (${lowTiers})))
        RETURNING 1
     ) SELECT count(*)::int AS n FROM deleted`;
  const runDelete = async (exec: Exec): Promise<number> => {
    const [row] = await exec.executeRaw<{ n: number }>(deleteSql, [olderThanDays]);
    return Number(row?.n ?? 0);
  };
  if (typeof engine.transaction === 'function') {
    return engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL row_security = off');
      return runDelete(tx);
    });
  }
  return runDelete(engine);
}

/**
 * What a fact or take writer does with one row (B3/B4):
 *   - `insert`: write the row; when `assessment.verdict` is `flag`, call
 *     `recordFlaggedRow` with the inserted id in the same transaction.
 *   - `hold`: do not insert; call `recordWriteGateHold(tx, hold)` and return
 *     the verb error `write_held` (`writeHeldError`).
 *   - `reject`: do not insert; refuse with `writeGateRejectedError`.
 */
export interface GatedRowDecision {
  assessment: WriteGateAssessment;
  action: 'insert' | 'hold' | 'reject';
  hold: WriteGateHoldInput | null;
  requestId: string | null;
}

export interface GatedRowContext {
  sourceId: string;
  slug?: string | null;
  /** The permanent id of the page, when the caller already read it (see WriteGateHoldInput.pageId). */
  pageId?: number | null;
  /** The row exactly as the writer would insert it (kept in the hold). */
  payload: Record<string, unknown>;
  input: WriteGateInput;
  cfg: WriteGateConfig;
}

function decide(kind: WriteGateHoldKind, assessment: WriteGateAssessment, texts: ReadonlyArray<string | null | undefined>, ctx: GatedRowContext): GatedRowDecision {
  const requestId = ctx.input.requestId ?? null;
  if (assessment.verdict === 'reject') return { assessment, action: 'reject', hold: null, requestId };
  if (assessment.verdict !== 'quarantine') return { assessment, action: 'insert', hold: null, requestId };
  return {
    assessment, action: 'hold', requestId,
    hold: { kind, sourceId: ctx.sourceId, slug: ctx.slug ?? '', pageId: ctx.pageId ?? null, payload: ctx.payload, texts, assessment, origin: ctx.input.origin ?? null, requestId: ctx.input.requestId ?? null },
  };
}

export function decideFactWrite(row: GateFactRow, ctx: GatedRowContext): GatedRowDecision {
  return decide('fact', assessFactForGate(row, ctx.input, ctx.cfg), [row.fact, row.context, row.value], ctx);
}

export function decideTakeWrite(row: GateTakeRow, ctx: GatedRowContext): GatedRowDecision {
  return decide('take', assessTakeForGate(row, ctx.input, ctx.cfg), [row.claim, row.source, row.evidence], ctx);
}

/** Record a flagged row's receipt after insert (no-op unless the verdict is `flag`). */
export function recordFlaggedRow(tx: Exec, decision: GatedRowDecision, target: { table: 'facts' | 'takes' | 'timeline_entries'; id: string | number; sourceId: string }): Promise<number | null> {
  if (decision.assessment.verdict !== 'flag') return Promise.resolve(null);
  return recordWriteGateReceipt(tx, { targetTable: target.table, targetId: target.id, sourceId: target.sourceId, assessment: decision.assessment, requestId: decision.requestId });
}
