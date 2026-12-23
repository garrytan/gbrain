import type { Migration } from './types.ts';
import { failClosedLedgerGuards } from '../guard-ledger-checks.ts';
import { FACT_MARKS_FUNCTION_SQL } from '../facts/claim-marks.ts';

/** Puts `marks` into `table`'s primary key when it is not there yet, under the name CREATE TABLE gives it. */
function keyWithMarksSql(table: string, columns: string): string {
  return `
DO $key$
DECLARE old_key TEXT;
BEGIN
  SELECT c.conname INTO old_key FROM pg_constraint c WHERE c.conrelid = '${table}'::regclass AND c.contype = 'p';
  IF old_key IS NULL OR NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = '${table}'::regclass AND c.contype = 'p' AND a.attname = 'marks') THEN
    IF old_key IS NOT NULL THEN EXECUTE format('ALTER TABLE ${table} DROP CONSTRAINT %I', old_key); END IF;
    ALTER TABLE ${table} ADD CONSTRAINT ${table}_pkey PRIMARY KEY (${columns}, marks);
  END IF;
END $key$;`;
}

/**
 * A gbrain from before this migration names no marks when it records a forget, and it takes any row with the claim's
 * fingerprint for "already forgotten", so for "12%" next to a forgotten "-12%" it would clear no page and still report the
 * claim as forgotten. That forget is refused until the server is upgraded; every other one is kept for every spelling.
 */
const UNMARKED_WITHDRAWAL_SQL = `
CREATE OR REPLACE FUNCTION gbrain_mark_unmarked_withdrawal() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
  BEGIN
    IF EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = NEW.source_id AND w.visibility = NEW.visibility
        AND w.fact_hash = NEW.fact_hash AND w.subject IN ('*', NEW.subject) AND w.marks <> '*')
      AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = NEW.source_id AND w.visibility = NEW.visibility
        AND w.fact_hash = NEW.fact_hash AND w.subject IN ('*', NEW.subject) AND w.marks = '*') THEN
      RAISE EXCEPTION 'writer_upgrade_required: a claim that differs only in its signs is already forgotten here, and this gbrain cannot tell the two apart; upgrade it, then forget the claim again' USING ERRCODE = '42501';
    END IF;
    NEW.marks := '*';
    RETURN NEW;
  END
  $fn$;
ALTER TABLE fact_withdrawals ALTER COLUMN marks DROP DEFAULT;
DROP TRIGGER IF EXISTS fact_withdrawals_mark_unmarked ON fact_withdrawals;
CREATE TRIGGER fact_withdrawals_mark_unmarked BEFORE INSERT ON fact_withdrawals
  FOR EACH ROW WHEN (NEW.marks IS NULL) EXECUTE FUNCTION gbrain_mark_unmarked_withdrawal();`;

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// The claim fingerprint ignores signs, so "-12%" and "12%" share one, and forgetting or purging the one hid or refused the
// other. The three ledgers now also keep the claim's signs (facts/claim-marks.ts) as part of their key. Every row they
// already hold gets '*': it does not say which of the two was meant, so it keeps covering both, and nothing forgotten or
// purged before the upgrade comes back. No fact, take or page is read or written. A guard another role owns keeps its
// body, which ignores the signs and so still refuses both; the next migration run of its owner re-creates it.
export const v365: Migration = {
  version: 365,
  name: 'fact_ledger_marks',
  idempotent: true,
  sql: `
${FACT_MARKS_FUNCTION_SQL};
ALTER TABLE fact_withdrawals ADD COLUMN IF NOT EXISTS marks TEXT NOT NULL DEFAULT '*';
ALTER TABLE fact_purges ADD COLUMN IF NOT EXISTS marks TEXT NOT NULL DEFAULT '*';
ALTER TABLE take_purges ADD COLUMN IF NOT EXISTS marks TEXT NOT NULL DEFAULT '*';
${keyWithMarksSql('fact_withdrawals', 'source_id, visibility, subject, fact_hash')}
${keyWithMarksSql('fact_purges', 'source_id, visibility, subject, fact_hash')}
${keyWithMarksSql('take_purges', 'source_id, subject, claim_hash')}
${UNMARKED_WITHDRAWAL_SQL}
`,
  handler: async engine => {
    const { left, role } = await failClosedLedgerGuards(engine);
    if (left.length > 0) {
      process.stderr.write(`  guards: ${left.length} withdrawal or purge guard(s) keep their body from before signs counted (${left.join(', ')}), so a claim whose opposite sign was forgotten or purged is still refused: `
        + `CREATE OR REPLACE FUNCTION needs the owner. As that role run ALTER FUNCTION public.<name>() OWNER TO ${role}, or connect gbrain as it; the next migration run re-creates them (docs/ENGINES.md#purge-and-withdrawal-guards).\n`);
    }
  },
};
