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
 * 2. `notWithdrawnFactSql` splits v2 and v1 into separate `NOT EXISTS` clauses
 *    whose sole hash-/merge-joinable equality is `w.fact_hash = <fp>`
 *    (`source_id` and `visibility` are `NOT NULL` on both tables and compared
 *    with `IS NOT DISTINCT FROM`), making a visibility-only or
 *    `(source_id, visibility)`-only Merge Anti Join impossible on an unanalyzed
 *    `fact_withdrawals` table.
 */

export function factFingerprintsLateralSql(factAlias = 'f', fpAlias = 'fp'): string {
  return `CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(${factAlias}.fact) AS fp, gbrain_fact_fingerprint_v1(${factAlias}.fact) AS fp_v1 OFFSET 0) ${fpAlias}`;
}

export interface FactWithdrawalMatchOpts {
  factAlias?: string;
  withdrawalAlias?: string;
  subjectSql: string;
  fpExpr?: string;
  fpV1Expr?: string;
  matchVisibility?: boolean;
  /**
   * 'equal' (default): compares source_id/visibility with = so point lookups
   * and correlated SubPlans keep the leading (source_id, visibility) B-tree
   * Index Cond on fact_withdrawals_pkey.
   * 'distinct' (for bulk multi-row WHERE anti-joins): compares source_id and
   * visibility with IS NOT DISTINCT FROM so w.fact_hash is the sole
   * hash-/merge-joinable equality, preventing visibility-only Merge Anti Joins.
   */
  keyMatch?: 'distinct' | 'equal';
}

function withdrawalExistsPair(opts: FactWithdrawalMatchOpts): [string, string] {
  const f = opts.factAlias ?? 'f';
  const w = opts.withdrawalAlias ?? 'w';
  const op = opts.keyMatch === 'distinct' ? 'IS NOT DISTINCT FROM' : '=';
  const fp = opts.fpExpr ?? `gbrain_fact_fingerprint(${f}.fact)`;
  const fpV1 = opts.fpV1Expr ?? `gbrain_fact_fingerprint_v1(${f}.fact)`;
  const vis = opts.matchVisibility === false ? '' : ` AND ${w}.visibility ${op} ${f}.visibility`;
  const one = (hashExpr: string) =>
    `EXISTS (SELECT 1 FROM fact_withdrawals ${w} WHERE ${w}.source_id ${op} ${f}.source_id${vis} AND ${opts.subjectSql} AND ${w}.fact_hash = ${hashExpr})`;
  return [one(fp), one(fpV1)];
}

export function notWithdrawnFactSql(opts: FactWithdrawalMatchOpts): string {
  const [v2, v1] = withdrawalExistsPair(opts);
  return `NOT ${v2} AND NOT ${v1}`;
}

export function isWithdrawnFactSql(opts: FactWithdrawalMatchOpts): string {
  const [v2, v1] = withdrawalExistsPair(opts);
  return `(${v2} OR ${v1})`;
}
