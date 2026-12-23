import type { Migration } from './types.ts';
import { failClosedLedgerGuards } from '../guard-ledger-checks.ts';
import { FACT_LEDGER_MARKS_SQL } from '../facts/claim-marks.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// The claim fingerprint ignores signs, so "-12%" and "12%" share one, and forgetting or purging the one hid or
// refused the other. The three ledgers now also keep the claim's signs (facts/claim-marks.ts), and claim_id, a hash
// of all that names a row, is their key, because a long subject and long signs do not fit an index entry. Every row
// they already hold gets '*': it does not say which of the two was meant, so it keeps covering both, and nothing
// forgotten or purged before the upgrade comes back. No fact, take or page is read or written. A page trigger keeps
// an older gbrain on the same database from saving a page without the fact whose opposite was forgotten. A guard
// another role owns keeps its body, which ignores the signs and so still refuses both; the next migration run of its
// owner re-creates it.
export const v361: Migration = {
  version: 361,
  name: 'fact_ledger_marks',
  idempotent: true,
  sql: FACT_LEDGER_MARKS_SQL,
  handler: async engine => {
    const { left, role } = await failClosedLedgerGuards(engine);
    if (left.length > 0) {
      process.stderr.write(`  guards: ${left.length} withdrawal or purge guard(s) keep their body from before signs counted (${left.join(', ')}), so a claim whose opposite sign was forgotten or purged is still refused: `
        + `CREATE OR REPLACE FUNCTION needs the owner. As that role run ALTER FUNCTION public.<name>() OWNER TO ${role}, or connect gbrain as it; the next migration run re-creates them (docs/ENGINES.md#purge-and-withdrawal-guards).\n`);
    }
  },
};
