import type { Migration } from './types.ts';
import { failClosedLedgerGuards } from '../guard-ledger-checks.ts';
import { FACT_WITHDRAWAL_STAMP_SETTING } from '../persistence/attribution-schema.ts';
import { withdrawalCoversRowSql } from '../facts/withdrawal-schema.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// A claim forgotten on the scope page (memory/scope) is withdrawn under subject 'memory/scope'
// (access/member-facts.ts factWithdrawalSubjectSql), but the two facts insert guards had no scope-page arm, so the same
// claim saved again on the scope page was stored active (and the embedding backfill then sent it to the provider). Both
// guards now build the canonical rule (facts/withdrawal-schema.ts withdrawalCoversRowSql). Like v321, this replaces only
// the functions (re-creating their triggers would take an ACCESS EXCLUSIVE lock on facts); a guard another role owns is
// left and named on stderr, never an abort, and every later migration run re-creates it once a role that owns it runs
// (failClosedLedgerGuards reads each guard's marker).
//
// Then it expires, as the fixed insert guard would have at insert, the active scope-page rows that a 'memory/scope'
// withdrawal of their claim covers: expired_at = the earliest such withdrawn_at, valid_until no later. No other row and
// no column changes; vectors stay, as with every withdrawal. It runs under FACT_WITHDRAWAL_STAMP_SETTING, like the
// statement guard's stamp, so the rows keep their last_write_* values. A brain with no 'memory/scope' withdrawal reads
// one empty primary-key range and writes nothing.
export const EXPIRE_COVERED_SCOPE_FACTS_SQL = `UPDATE facts f SET expired_at = m.withdrawn_at, valid_until = LEAST(COALESCE(f.valid_until, m.withdrawn_at), m.withdrawn_at)
  FROM (SELECT a.id, min(w.withdrawn_at) AS withdrawn_at FROM fact_withdrawals w
      JOIN facts a ON a.source_id = w.source_id AND a.visibility = w.visibility AND a.source_markdown_slug = w.subject AND a.expired_at IS NULL
        AND w.fact_hash IN (gbrain_fact_fingerprint(a.fact), gbrain_fact_fingerprint_v1(a.fact))
      WHERE w.subject = 'memory/scope' AND ${withdrawalCoversRowSql('w', 'a')}
      GROUP BY a.id) m
  WHERE f.id = m.id AND f.expired_at IS NULL
  RETURNING f.id`;

export const v350: Migration = {
  version: 350,
  name: 'scope_page_withdrawal_guards',
  idempotent: true,
  sql: '',
  handler: async engine => {
    const { left, role } = await failClosedLedgerGuards(engine);
    if (left.length > 0) {
      process.stderr.write(`  guards: ${left.length} withdrawal guard(s) keep their body from before the scope-page rule (${left.join(', ')}): `
        + `CREATE OR REPLACE FUNCTION needs the owner. As that role run ALTER FUNCTION public.<name>() OWNER TO ${role}, or connect gbrain as it; the next migration run re-creates them (docs/ENGINES.md#purge-and-withdrawal-guards).\n`);
    }
    const expired = await engine.transaction(async tx => {
      await tx.executeRaw(`SELECT set_config('${FACT_WITHDRAWAL_STAMP_SETTING}', 'on', true)`);
      const rows = await tx.executeRaw<{ id: number }>(EXPIRE_COVERED_SCOPE_FACTS_SQL);
      await tx.executeRaw(`SELECT set_config('${FACT_WITHDRAWAL_STAMP_SETTING}', '', true)`);
      return rows.length;
    });
    if (expired > 0) process.stderr.write(`  facts: expired ${expired} scope-page claim(s) that a forget of that claim on the scope page covers.\n`);
  },
};
