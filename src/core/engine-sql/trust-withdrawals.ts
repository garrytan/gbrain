import { MOVE_WITHDRAWAL_SUBJECT_SQL } from '../facts/withdrawal-schema.ts';
/**
 * Trust: the fact withdrawal ledger (`fact_withdrawals`, facts/withdrawal-schema.ts). Each function runs the statement
 * its caller ran through `executeRaw`, with the same text and parameters, on the engine's own raw path; only its home
 * moved. `isFactWithdrawn` and `isFactPurged` also read
 * `fact_purges` (facts/purge-schema.ts): every writer runs them before it saves a claim (facts/withdrawal.ts).
 * `readSourcePurgeFlags` is the per-source purge probe of the import overlay (facts/purge-overlay.ts): whether the
 * source has any fact or take purge tombstone. `listPurgedTakeRows` is that overlay's take match: which incoming
 * takes-fence rows a take tombstone names.
 *
 * `readFactCacheWatermark` is the hot-memory cache's watermark (facts/meta-hook.ts): the ledger's row count and newest
 * withdrawal, plus a digest of the folder access rules and pending coverage, so a forget or a rulebook install in any
 * process changes it. `readTrustGeneration` is the other half of that cache identity: the trust policy generation
 * (`trust_policy_state`, eligibility/generation-schema.ts), which moves whenever cached proactive content could turn
 * wrong.
 *
 * The forget commit (recordFactWithdrawal, facts/withdrawal.ts; forget-prepare.ts) and the `fact_withdrawn` refusal
 * (factWithdrawnRefusal, facts/single-prepare.ts) also read and write `facts`, `pages` and `decide_review_queue`:
 * `lockFactForWithdrawal` locks the claim, `queueWithdrawalReview` queues its overnight review,
 * `listSegmentedPagesBySlug`, `bumpWithdrawnPageRevisions` and `readPageRevisions` move the changed pages' revisions,
 * `appendFactForgetReason` notes the reason, and `readFactWithdrawnRow` / `readFactWithdrawnBacking` read the
 * withdrawal a refused save met. The lock and the two refusal reads are whole static texts from
 * facts/withdrawal-statements.ts, passed as they are, because the refusal reads reuse placeholders.
 */
import type { SqlExecutor } from './executor.ts';
import type { LegacyUnscopedRead } from './brands.ts';

/** Whether a purge tombstone of the source at `visibility` names the fingerprint of `claim` for subject '*' or `entitySlug`. */
export async function isFactPurged(exec: LegacyUnscopedRead, sourceId: string, visibility: string, claim: string, entitySlug: string | null): Promise<boolean> {
  const rows = await exec.executeRaw(`SELECT 1 FROM fact_purges WHERE source_id=$1 AND visibility=$2 AND fact_hash=gbrain_fact_fingerprint($3)
    AND (subject = '*' OR subject = $4::text) LIMIT 1`, [sourceId, visibility, claim, entitySlug]);
  return rows.length > 0;
}

export async function insertFactWithdrawal(exec: SqlExecutor, sourceId: string, visibility: string, claim: string, subject: string, withdrawnAt: string | null): Promise<boolean> {
  const inserted = await exec.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at)
        VALUES ($1,$2,$4,gbrain_fact_fingerprint($3),COALESCE($5::timestamptz,now())) ON CONFLICT DO NOTHING RETURNING fact_hash`, [sourceId, visibility, claim, subject, withdrawnAt]);
  return inserted.length > 0;
}

/** Whether the source has any fact purge tombstone and any take purge tombstone (one indexed probe each). */
export async function readSourcePurgeFlags(exec: LegacyUnscopedRead, sourceId: string): Promise<{ facts: boolean; takes: boolean }> {
  const [row] = await exec.executeRaw<{ facts: boolean; takes: boolean }>(`SELECT
    EXISTS (SELECT 1 FROM fact_purges WHERE source_id=$1) AS facts,
    EXISTS (SELECT 1 FROM take_purges WHERE source_id=$1) AS takes`, [sourceId]);
  return { facts: row?.facts === true, takes: row?.takes === true };
}

/** One take row of an incoming takes fence: its row number and its claim. */
export interface TakeClaimRow { row_num: number; claim: string }

/** The import overlay's take match: the row numbers of `takes` whose claim fingerprint a take tombstone of the source names, under subject '*' or `subject` (any subject when null), each once. No set order. */
export async function listPurgedTakeRows(exec: LegacyUnscopedRead, sourceId: string, takes: readonly TakeClaimRow[], subject: string | null): Promise<number[]> {
  const rows = await exec.executeRaw<{ row_num: number }>(`SELECT DISTINCT i.row_num
      FROM jsonb_to_recordset($2::text::jsonb) AS i(row_num integer, claim text)
      JOIN take_purges p ON p.source_id=$1 AND p.claim_hash=gbrain_fact_fingerprint(i.claim)
        AND ($3::text IS NULL OR p.subject='*' OR p.subject=$3::text)`,
    [sourceId, JSON.stringify(takes.map(t => ({ row_num: t.row_num, claim: t.claim }))), subject]);
  return rows.map(r => Number(r.row_num));
}

export async function hasCoveringFactWithdrawal(exec: LegacyUnscopedRead, sourceId: string, visibility: string, factHash: string, claim: string, subject: string): Promise<boolean> {
  const rows = await exec.executeRaw(`SELECT 1 FROM fact_withdrawals
    WHERE source_id=$1 AND visibility=$2 AND fact_hash IN ($3,gbrain_fact_fingerprint($5),gbrain_fact_fingerprint_v1($5)) AND (subject='*' OR subject=$4) LIMIT 1`,
  [sourceId, visibility, factHash, subject, claim]);
  return rows.length > 0;
}

export async function isFactWithdrawn(exec: LegacyUnscopedRead, sourceId: string, visibility: string | null, claim: string, entitySlug: string | null, memberPage: string | null): Promise<boolean> {
  const rows = await exec.executeRaw(`SELECT 1 FROM fact_withdrawals
    WHERE source_id=$1 AND ($2::text IS NULL OR visibility=$2) AND fact_hash IN (gbrain_fact_fingerprint($3),gbrain_fact_fingerprint_v1($3))
      AND (subject = '*' OR subject = $4::text OR subject = $5::text)
    UNION ALL SELECT 1 FROM fact_purges WHERE source_id=$1 AND ($2::text IS NULL OR visibility=$2) AND fact_hash IN (gbrain_fact_fingerprint($3))
      AND (subject = '*' OR subject = $4::text) LIMIT 1`, [sourceId, visibility, claim, entitySlug, memberPage]);
  return rows.length > 0;
}

export async function appendFactForgetReason(exec: SqlExecutor, id: number, sourceId: string, note: string): Promise<void> {
  await exec.executeRaw(`UPDATE facts SET context=concat_ws(' | ',NULLIF(context,''),$3::text)
        WHERE id=$1 AND source_id=$2`, [id, sourceId, note]);
}

/** One row of an incoming facts fence: its row number, its claim and its visibility. */
export interface WithdrawalClaimRow { row_num: number; claim: string; visibility: string }

/** The earliest withdrawal of a claim row. */
export interface WithdrawalDateRow { row_num: number; withdrawn_at: Date }

/**
 * The earliest withdrawal of each fence row (preserveWithdrawnFenceRows, facts/withdrawal.ts): a withdrawal of the
 * source with the row's fingerprint or v1 fingerprint, at the row's visibility, under subject '*' or `subject` (any
 * subject when null). Rows with no withdrawal are absent; no set order; [] for no claims. The CTE fingerprints each
 * incoming claim once: inside the join condition the planner re-evaluated both fingerprint functions for every
 * (claim, withdrawal) pair, so a 28-row fence against 400 withdrawals spent 4 s. The text is the statement the caller
 * ran through `executeRaw` (test/fact-withdrawal-dates-sql-pin.test.ts).
 */
export async function listFactWithdrawalDates(exec: LegacyUnscopedRead, sourceId: string, claims: readonly WithdrawalClaimRow[], subject: string | null): Promise<WithdrawalDateRow[]> {
  if (!claims.length) return [];
  const rows = await exec.executeRaw<{ row_num: number; withdrawn_at: string }>(
    `WITH incoming AS MATERIALIZED (SELECT i.visibility, gbrain_fact_fingerprint(i.claim) AS fp, gbrain_fact_fingerprint_v1(i.claim) AS fp_v1, i.row_num
        FROM jsonb_to_recordset($2::text::jsonb) AS i(row_num integer,claim text,visibility text))
      SELECT incoming.row_num, min(w.withdrawn_at)::text AS withdrawn_at FROM incoming
      JOIN fact_withdrawals w ON w.source_id=$1 AND w.visibility=incoming.visibility
        AND w.fact_hash IN (incoming.fp,incoming.fp_v1)
        AND ($3::text IS NULL OR w.subject = '*' OR w.subject = $3::text)
      GROUP BY incoming.row_num`,
    [sourceId, JSON.stringify(claims.map(c => ({ row_num: c.row_num, claim: c.claim, visibility: c.visibility }))), subject],
  );
  return rows.map(r => ({ row_num: Number(r.row_num), withdrawn_at: new Date(r.withdrawn_at) }));
}

export async function moveFactWithdrawalSubject(exec: SqlExecutor, sourceId: string, oldSlug: string, newSlug: string): Promise<void> {
  await exec.executeRaw(MOVE_WITHDRAWAL_SUBJECT_SQL, [sourceId, oldSlug, newSlug]);
}

export async function hasFactWithdrawalForSubject(exec: LegacyUnscopedRead, sourceId: string, subject: string): Promise<boolean> {
  const [withdrawn] = await exec.executeRaw('SELECT 1 FROM fact_withdrawals WHERE source_id=$1 AND subject=$2 LIMIT 1', [sourceId, subject]);
  return withdrawn !== undefined;
}
