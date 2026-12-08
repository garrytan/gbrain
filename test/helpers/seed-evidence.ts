/**
 * (Names follow the test opt-in rule `GBRAIN_TEST_<AREA>_<WHAT>`: only those survive test/helpers/operator-env-policy.ts.)
 * The Postgres evidence lane for the shadow seed (plan: "Postgres evidence lane"). With GBRAIN_TEST_RUST_ADDON_REQUIRED=1 and
 * GBRAIN_TEST_SEED_EVIDENCE=1 a case whose prerequisite is missing (database, addon, pooler URL, PG17 URL) FAILS with
 * "required case skipped: ..." instead of skipping, and the run prints `seed-evidence: run=N skipped=M` to stderr. Without
 * the lane the same cases skip, as every other e2e file does.
 */
import { afterAll, describe, test } from 'bun:test';

export const EVIDENCE = process.env.GBRAIN_TEST_SEED_EVIDENCE === '1' && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1';

export const tally = { run: 0, skipped: 0, skippedWhy: [] as string[] };

export type Need = readonly [met: boolean, why: string];

const missing = (needs: readonly Need[]): string[] => needs.filter(([met]) => !met).map(([, why]) => why);

/** A suite that needs `needs`: it runs when all are met; else it is skipped, or in the evidence lane it fails. */
export function evidenceSuite(name: string, needs: readonly Need[], body: () => void): void {
  const absent = missing(needs);
  if (absent.length === 0) {
    describe(name, () => {
      body();
      afterAll(() => { process.stderr.write(`seed-evidence[${name}]: run=${tally.run} skipped=${tally.skipped}${tally.skippedWhy.length ? ` (${tally.skippedWhy.join('; ')})` : ''}\n`); });
    });
    return;
  }
  const why = absent.join('; ');
  tally.skipped++; tally.skippedWhy.push(`${name}: ${why}`);
  if (EVIDENCE) describe(name, () => { test('required case skipped', () => { throw new Error(`required case skipped: ${why}`); }); });
  else describe.skip(name, body);
}

/** A test that counts itself as run. */
export function evTest(name: string, fn: () => Promise<void> | void, timeoutMs?: number): void {
  test(name, async () => { tally.run++; await fn(); }, timeoutMs);
}

/** A test that needs `needs`: with one missing it is skipped (counted), and in the evidence lane it fails. */
export function evTestNeeds(name: string, needs: readonly Need[], fn: () => Promise<void> | void, timeoutMs?: number): void {
  const absent = missing(needs);
  if (absent.length === 0) return evTest(name, fn, timeoutMs);
  const why = absent.join('; ');
  tally.skipped++; tally.skippedWhy.push(`${name}: ${why}`);
  if (EVIDENCE) test(name, () => { throw new Error(`required case skipped: ${why}`); });
  else test.skip(name, () => {});
}

/** `describe` for a file that needs the database: with it, plain `describe`; without it, a skip, or in the evidence lane a failing case. */
export function describeWithDatabase(has: boolean): (name: string, body: () => void) => void {
  if (has) return describe;
  if (!EVIDENCE) return describe.skip;
  return (name: string) => describe(name, () => { test('required case skipped', () => { throw new Error('required case skipped: DATABASE_URL (GBRAIN_TEST_ALLOW_DATABASE_URL=1)'); }); });
}
