import { expect, test } from 'bun:test';
import { isWithdrawnFactSql, notWithdrawnFactSql, factFingerprintsLateralSql } from '../src/core/facts/withdrawal-join-sql.ts';
import { DRIFT_REFUSAL_SQL, GUARD_REFUSAL_SQL, supersessionOrderSql, supersessionSql } from '../src/core/persistence/terminal-classify.ts';
import { syncDeleteOrigin } from '../src/core/persistence/sync-delete-tombstones.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import * as text from '../src/core/engine-sql/part7b-7375-text.ts';

/** The 7.3/7.5 constant predicates are written out literally (the dynamic-SQL guard admits no builder call there); each must equal, byte for byte, what master's builder returns for the fixed aliases. */
const SUBJECT = "(w.subject = '*' OR w.subject = f.entity_slug)";
const rendered = (fragment: Parameters<typeof renderFragment>[0]) => { const { text: sql, params } = renderFragment(fragment); expect(params).toEqual([]); return sql; };

test.each([
  ['WITHDRAWN_FACT', text.WITHDRAWN_FACT, isWithdrawnFactSql({ subjectSql: SUBJECT, fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1' })],
  ['NOT_WITHDRAWN_FACT', text.NOT_WITHDRAWN_FACT, notWithdrawnFactSql({ subjectSql: SUBJECT, fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1', keyMatch: 'distinct' })],
  ['FACT_FINGERPRINTS_LATERAL', text.FACT_FINGERPRINTS_LATERAL, factFingerprintsLateralSql('f', 'fp')],
  ['GUARD_REFUSAL', text.GUARD_REFUSAL, GUARD_REFUSAL_SQL('r')],
  ['DRIFT_REFUSAL', text.DRIFT_REFUSAL, DRIFT_REFUSAL_SQL('r')],
  ['SUPERSESSION', text.SUPERSESSION, supersessionSql('r', 'c')],
  ['SUPERSESSION_ORDER', text.SUPERSESSION_ORDER, supersessionOrderSql('r', 'c')],
  ['SYNC_DELETE_ORIGIN', text.SYNC_DELETE_ORIGIN, syncDeleteOrigin('p')],
])('%s equals the master builder text', (_name, fragment, master) => {
  expect(rendered(fragment)).toBe(master);
});
