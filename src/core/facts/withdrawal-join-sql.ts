/**
 * #6960 / #11350: SQL helpers for matching `facts` rows against `fact_withdrawals`
 * without letting Postgres recompute `gbrain_fact_fingerprint*` per
 * `(fact, withdrawal)` pair.
 *
 * Two independent planner guards compose here:
 * 1. `factFingerprintsLateralSql` computes both v2 and v1 fingerprints once per
 *    candidate fact row behind an `OFFSET 0` fence, so Postgres cannot push the
 *    function calls back into a Nested Loop or Merge Join Filter even when
 *    `fact_withdrawals` has stale 1-row statistics.
 * 2. `notWithdrawnFactSql` splits v2 and v1 into separate `NOT EXISTS` clauses.
 *    By default (`keyMatch: 'distinct'`) it compares NOT NULL `source_id` and
 *    `visibility` with `IS NOT DISTINCT FROM` so `w.fact_hash = <fp>` is the
 *    sole hash-/merge-joinable equality, making a visibility-only or
 *    `(source_id, visibility)`-only Merge Anti Join impossible on an unanalyzed
 *    `fact_withdrawals` table. Point lookups and correlated SubPlans pass
 *    `keyMatch: 'equal'` (also the default for `isWithdrawnFactSql`) to keep
 *    the leading `(source_id, visibility)` prefix in `fact_withdrawals_claim_idx`
 *    Index Cond.
 */

import { readLedgerMarksSql } from './ledger-marks-read.ts';

/** `subjectSql` for a withdrawal `w` of fact `f`'s claim under every subject or the fact's entity. */
export function entityWithdrawalSql(w: string, f: string): string {
  return `(${w}.subject = '*' OR ${w}.subject = ${f}.entity_slug) AND ${readLedgerMarksSql(w, `${f}.fact`)}`;
}

export function factFingerprintsLateralSql(factAlias = 'f', fpAlias = 'fp'): string {
  return `CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(${factAlias}.fact) AS fp, gbrain_fact_fingerprint_v1(${factAlias}.fact) AS fp_v1 OFFSET 0) ${fpAlias}`;
}

export interface FactWithdrawalMatchOpts {
  factAlias?: string;
  withdrawalAlias?: string;
  /** Which subjects and spellings `w` covers: `withdrawalCoversRowSql` or `entityWithdrawalSql`, both of which test the marks. */
  subjectSql: string;
  fpExpr?: string;
  fpV1Expr?: string;
  matchVisibility?: boolean;
  /**
   * Optional constant source_id SQL expression (e.g. '$1') when the outer query
   * already pins `f.source_id = $1`. Emits `w.source_id = <sourceIdExpr>` so
   * Postgres narrows fact_withdrawals to that single source via that index's prefix
   * without making source_id a join key against `f`.
   */
  sourceIdExpr?: string;
  /**
   * 'distinct' (default for notWithdrawnFactSql): compares source_id/visibility
   * with IS NOT DISTINCT FROM so w.fact_hash is the sole hash-/merge-joinable
   * equality in multi-row anti-joins.
   * 'equal' (default for isWithdrawnFactSql; explicit opt-in for point UPDATEs
   * and correlated SubPlans): compares with = so fact_withdrawals_claim_idx keeps
   * its leading (source_id, visibility) Index Cond.
   */
  keyMatch?: 'distinct' | 'equal';
}

function withdrawalExistsPair(opts: FactWithdrawalMatchOpts, defaultKeyMatch: 'distinct' | 'equal'): [string, string] {
  const f = opts.factAlias ?? 'f';
  const w = opts.withdrawalAlias ?? 'w';
  const op = (opts.keyMatch ?? defaultKeyMatch) === 'distinct' ? 'IS NOT DISTINCT FROM' : '=';
  const fp = opts.fpExpr ?? `gbrain_fact_fingerprint(${f}.fact)`;
  const fpV1 = opts.fpV1Expr ?? `gbrain_fact_fingerprint_v1(${f}.fact)`;
  const sourceCond = opts.sourceIdExpr ? `${w}.source_id = ${opts.sourceIdExpr}` : `${w}.source_id ${op} ${f}.source_id`;
  const vis = opts.matchVisibility === false ? '' : ` AND ${w}.visibility ${op} ${f}.visibility`;
  const one = (hashExpr: string) =>
    `EXISTS (SELECT 1 FROM fact_withdrawals ${w} WHERE ${sourceCond}${vis} AND ${opts.subjectSql} AND ${w}.fact_hash = ${hashExpr})`;
  return [one(fp), one(fpV1)];
}

export function notWithdrawnFactSql(opts: FactWithdrawalMatchOpts): string {
  const [v2, v1] = withdrawalExistsPair(opts, 'distinct');
  return `NOT ${v2} AND NOT ${v1}`;
}

export function isWithdrawnFactSql(opts: FactWithdrawalMatchOpts): string {
  const [v2, v1] = withdrawalExistsPair(opts, 'equal');
  return `(${v2} OR ${v1})`;
}
