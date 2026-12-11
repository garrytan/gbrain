import type { Migration } from './types.ts';
import { failClosedLedgerGuards } from '../guard-ledger-checks.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// A claim forgotten on the scope page (memory/scope) is withdrawn under subject 'memory/scope'
// (access/member-facts.ts factWithdrawalSubjectSql), but the two facts insert guards had no scope-page arm, so the same
// claim saved again on the scope page was stored active (and the embedding backfill then sent it to the provider). Both
// guards now build the canonical rule (facts/withdrawal-schema.ts withdrawalCoversRowSql). Like v321, this replaces only
// the functions (re-creating their triggers would take an ACCESS EXCLUSIVE lock on facts); a guard another role owns is
// left and named on stderr, never an abort, and every later migration run re-creates it once a role that owns it runs
// (failClosedLedgerGuards reads each guard's marker). No row is read or written: a scope-page row saved active before
// the fix stays active (expiring it here would bypass the managed writer guard and the git-canonical fence). The
// embedding backfill and census skip it by the canonical rule; reads that test only expired_at (search's saved-facts
// match) still return it, as before the fix, until a managed repair expires such rows.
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
  },
};
