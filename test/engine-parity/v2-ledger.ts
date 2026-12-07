/**
 * Fixtures for the parity cases that put a ledger row under the pre-v353 ("v2") fingerprint of a claim that holds U+0085.
 *
 * The arms answer these differently on purpose, so a case settles its answer here rather than compare the arms as they are:
 *  - Postgres on an en_US.utf8 host stores a locale-folded hash for the claim (`gbrain_fact_fingerprint_v2` answers it) and
 *    honours a ledger row under it. On any other locale the function answers NULL and the case would prove nothing, so
 *    the case fails there instead of passing quietly.
 *  - PGLite's `[[:space:]]` is an explicit list that already holds U+0085, so its `_v2` is NULL by design and it never
 *    stores a locale-folded hash (src/core/facts/withdrawal-schema.ts, the note above FACT_FINGERPRINT_FUNCTION_STATEMENTS
 *    and `gbrain_fact_fingerprint_v2`): no row is lost there, and the ledger row is not honoured.
 *  - The Rust store follows Postgres, whatever Postgres answers in the same run: the shadow seed copies a Postgres
 *    primary's hashes as they are.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { ParityBackend } from './harness.ts';

/** A claim whose old (locale) fold keeps U+0085, and that fold's hash on en_US.utf8: sha256 of `alpha\u0085beta`. */
export const V2_CLAIM = 'Alpha\u0085Beta.';
export const V2_HASH = 'aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec';
/** The same claim spelled with U+1680, which en_US.utf8 folds as space where the current fold keeps it. */
export const OGHAM_CLAIM = 'Alpha\u1680Beta.';

const SOURCE = 'default';

/** Fails, with the locale it found, unless the Postgres arm's database is en_US.utf8 for both collation and character class. */
export async function assertEnUsPostgres(engine: BrainEngine): Promise<void> {
  const [row] = await engine.executeRaw<{ datcollate: string; datctype: string }>(
    'SELECT datcollate, datctype FROM pg_database WHERE datname = current_database()');
  const locale = `LC_COLLATE=${row?.datcollate} LC_CTYPE=${row?.datctype}`;
  const enUs = /^en_US\.utf-?8$/i;
  expect(enUs.test(row?.datcollate ?? '') && enUs.test(row?.datctype ?? ''),
    `the Postgres test database must be en_US.utf8 (found ${locale}): on another locale gbrain_fact_fingerprint_v2 answers NULL and this case proves nothing`).toBe(true);
  const [v2] = await engine.executeRaw<{ v2: string | null }>('SELECT gbrain_fact_fingerprint_v2($1) AS v2', [V2_CLAIM]);
  expect(v2?.v2, `gbrain_fact_fingerprint_v2 of the U+0085 claim on ${locale}`).toBe(V2_HASH);
}

/** Records ledger withdrawals under hashes as given (no typed writer takes a hash; `insertFactWithdrawal` computes it). */
export async function ledgerWithdrawals(engine: BrainEngine, backend: ParityBackend, rows: Array<{ visibility: 'world' | 'private'; subject: string; hash: string }>): Promise<void> {
  const at = '2026-06-01T00:00:00.000Z';
  if (backend === 'rust') {
    // A shadow seed stores a primary's `fact_hash` as it is (rust/docs/store/seed.md). It needs a store nothing has written to
    // and one seed id, so a case calls this once, before its first write.
    const seeded = rows.map(r => ({ source_id: SOURCE, visibility: r.visibility, subject: r.subject, fact_hash: r.hash, withdrawn_at: at }));
    await (engine as unknown as RustEngine).openStore('seedV2Withdrawal').brain.importRelation('seed-v2-withdrawal', 'fact_withdrawals', seeded, null);
    return;
  }
  for (const r of rows) {
    await engine.executeRaw('INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, withdrawn_at) VALUES ($1, $2, $3, $4, $5::timestamptz)',
      [SOURCE, r.visibility, r.subject, r.hash, at]);
  }
}

/** Records a purge tombstone under `hash` as given. */
export const ledgerPurge = (engine: BrainEngine, row: { visibility: 'world' | 'private'; subject: string; hash: string }): Promise<boolean> =>
  engine.insertFactPurge({ sourceId: SOURCE, visibility: row.visibility, subject: row.subject, factHash: row.hash,
    requestId: '6f9619ff-8b86-4d01-b42d-00cf4fc964aa', actor: 'owner:local', reason: 'parity' });

/**
 * One case's answer per arm. `honoured` is what Postgres on en_US.utf8 answers and `ignored` what PGLite answers. Make one per
 * case, outside the arm loop: the Rust arm is held to the answer the Postgres arm gave in the same run, so a Rust reader
 * that leaves out the v2 hash is red on it and nothing here changes when that reader is fixed.
 */
export function v2Reference(honoured: unknown, ignored: unknown): (engine: BrainEngine, backend: ParityBackend, answer: unknown) => Promise<{ agreesWithItsFold: true }> {
  let postgres: { answer: unknown } | null = null;
  return async (engine, backend, answer) => {
    if (backend === 'postgres') {
      await assertEnUsPostgres(engine);
      expect(answer).toEqual(honoured);
      postgres = { answer };
    } else if (backend === 'pglite') {
      const [v2] = await engine.executeRaw<{ v2: string | null }>('SELECT gbrain_fact_fingerprint_v2($1) AS v2', [V2_CLAIM]);
      expect(v2?.v2, 'PGLite folds U+0085 as space in its explicit list, so its v2 fingerprint of the claim is NULL').toBeNull();
      expect(answer).toEqual(ignored);
    } else {
      expect(postgres, 'the Rust arm is held to the Postgres arm of the same run: run with DATABASE_URL').not.toBeNull();
      expect(answer).toEqual(postgres!.answer);
    }
    // The arms differ by design, so each is held to its own answer above and the harness compares only this.
    return { agreesWithItsFold: true };
  };
}
