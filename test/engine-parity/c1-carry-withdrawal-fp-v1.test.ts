/**
 * C1 carry parity: a withdrawal or purge row keyed only by a claim's v1 fingerprint (`gbrain_fact_fingerprint_v1`, the
 * key of ledger rows written before v174) still matches the claim in the two withdrawal reads a facts-fence import
 * makes, on every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `listFactWithdrawalDates` and `hasWithdrawnFenceClaim` match a claim by its fingerprint OR its v1
 *    fingerprint (engine-sql/trust-withdrawals.ts, engine-sql/withdrawal-fence.ts: `fact_hash IN (fp, fp_v1)`). A row
 *    keyed by a v1 fingerprint that differs from the current one covers only the claim form that produced it.
 *  - Regression: c1-carry-fact-withdrawal-fence.test.ts seeds every row through `insertFactWithdrawal` /
 *    `insertFactPurge` with the current fingerprint, so a store that dropped the v1 arm still passed it. Here the v1
 *    row is the only row that can give the earliest date of row 1 and the only one that covers the purged claim.
 *  - Seam: none. Real engines and typed members. The v1 withdrawal rows are seeded as ledger rows: SQL arms insert the
 *    hash with `executeRaw`; the Rust arm imports the same row through its store's seed import, as
 *    test/engine-parity/part7-seeded-embedding-withdrawal.test.ts does. Purge tombstones take the hash on every arm.
 *  - Negative control (run by hand, logged in the C1 notes): `min(` to `max(` in listFactWithdrawalDates flips row 1's
 *    date; dropping `incoming.fp_v1` from the fence join flips `v1Purge`; on Rust, normalizing the claim text in the
 *    store adapters does both.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';
const SLUG = 'people/fp-v1-example';
const T1 = '2026-02-01T10:00:00.000Z';
const T2 = '2026-03-01T10:00:00.000Z';
const T3 = '2026-01-15T10:00:00.000Z';
const REQUEST = '7a9619ff-8b86-4d01-b42d-00cf4fc964ab';

/**
 * Fingerprints captured from master's own SQL functions (the reference table of test/engine-parity/part7b-74-a2.test.ts).
 * For the spaced forms the v1 fingerprint differs from the current one; for the plain forms both are equal.
 */
const LIVE_SPACED = '  LIVE dup   claim.';
const LIVE_PLAIN = 'Live dup claim';
const DUP_SPACED = ' DUP\tclaim,  one. ';
const DUP_PLAIN = 'Dup claim one';
const FP = {
  [LIVE_SPACED]: { fp: 'e8a362ef502916a797afb38f364278a1aead9c96e102622a65d0814f9bc817f2', fp_v1: '10eab03503c5b68865f4212a13aa1387d994f604b696b02877722966a186827d' },
  [LIVE_PLAIN]: { fp: 'e8a362ef502916a797afb38f364278a1aead9c96e102622a65d0814f9bc817f2', fp_v1: 'e8a362ef502916a797afb38f364278a1aead9c96e102622a65d0814f9bc817f2' },
  [DUP_SPACED]: { fp: '4fb4febdad83a2e872ac27c8701a9a557057482a65771c6517887fd6919305fd', fp_v1: 'd1cc2c98bbee49fa05b4387135cb13769cd0e917bf814c8cae9ff70896c43e5c' },
  [DUP_PLAIN]: { fp: '4fb4febdad83a2e872ac27c8701a9a557057482a65771c6517887fd6919305fd', fp_v1: '4fb4febdad83a2e872ac27c8701a9a557057482a65771c6517887fd6919305fd' },
} as const;

const seededStores = new WeakSet<BrainEngine>();

/** A withdrawal row keyed by `factHash` as stored, not by a fingerprint the engine computes. */
async function withdrawalRow(engine: BrainEngine, visibility: string, subject: string, factHash: string, withdrawnAt: string): Promise<void> {
  if (engine instanceof RustEngine) {
    const seed = 'c1-carry-withdrawal-fp-v1';
    const store = engine.openStore(seed);
    // The seed import needs the source's fingerprint semantics bound first; the store's own fold (all claims here are ASCII).
    if (!seededStores.has(engine)) { await store.configureSeedFingerprintContext(seed, 'native-v1'); seededStores.add(engine); }
    await store.importRelation(seed, 'fact_withdrawals', [{ source_id: SRC, visibility, subject, fact_hash: factHash, withdrawn_at: withdrawnAt }]);
    return;
  }
  await engine.executeRaw('INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at) VALUES ($1,$2,$3,$4,$5::timestamptz)',
    [SRC, visibility, subject, factHash, withdrawnAt]);
}

async function purgeRow(engine: BrainEngine, visibility: string, subject: string, factHash: string): Promise<void> {
  const tombstone = { sourceId: SRC, visibility, subject, factHash, requestId: REQUEST, actor: 'owner:local', reason: 'parity' };
  if (engine instanceof RustEngine) await engine.openStore('insertFactPurge').brain.insertFactPurge(tombstone);
  else await engine.insertFactPurge(tombstone);
}

/** The v1-only ledger rows, plus one current-fingerprint withdrawal (later than the v1 row) for the same claim. */
async function seed(engine: BrainEngine): Promise<void> {
  if (!(engine instanceof RustEngine)) {
    // The reference hashes are the SQL functions' own on this arm.
    const rows = await engine.executeRaw<{ claim: string; fp: string; fp_v1: string }>(
      'SELECT c AS claim, gbrain_fact_fingerprint(c) AS fp, gbrain_fact_fingerprint_v1(c) AS fp_v1 FROM unnest($1::text[]) AS c', [Object.keys(FP)]);
    expect(Object.fromEntries(rows.map(r => [r.claim, { fp: r.fp, fp_v1: r.fp_v1 }]))).toEqual(FP);
  }
  await withdrawalRow(engine, 'world', '*', FP[LIVE_SPACED].fp_v1, T1);
  expect(await engine.insertFactWithdrawal(SRC, 'world', LIVE_PLAIN, SLUG, T2)).toBe(true);
  await withdrawalRow(engine, 'private', '*', FP[DUP_SPACED].fp_v1, T3);
  await purgeRow(engine, 'world', '*', FP[DUP_SPACED].fp_v1);
}

describe('C1 carry: withdrawal rows keyed by the v1 fingerprint', () => {
  parityTest('listFactWithdrawalDates takes the earliest date from a v1-only row', { methods: ['insertFactWithdrawal', 'listFactWithdrawalDates'] }, async (engine) => {
    await seed(engine);
    const claims = [
      { row_num: 1, claim: LIVE_SPACED, visibility: 'world' },
      { row_num: 2, claim: LIVE_PLAIN, visibility: 'world' },
      { row_num: 3, claim: DUP_SPACED, visibility: 'private' },
      { row_num: 4, claim: DUP_PLAIN, visibility: 'private' },
      { row_num: 5, claim: DUP_SPACED, visibility: 'world' },
    ];
    const dates = async (subject: string | null) => (await engine.listFactWithdrawalDates(SRC, claims, subject))
      .map(r => ({ row_num: r.row_num, withdrawn_at: r.withdrawn_at.toISOString() }))
      .sort((a, b) => a.row_num - b.row_num);
    const out = { any: await dates(null), subject: await dates(SLUG), other: await dates('people/other-example') };
    expect(out).toEqual({
      any: [{ row_num: 1, withdrawn_at: T1 }, { row_num: 2, withdrawn_at: T2 }, { row_num: 3, withdrawn_at: T3 }],
      subject: [{ row_num: 1, withdrawn_at: T1 }, { row_num: 2, withdrawn_at: T2 }, { row_num: 3, withdrawn_at: T3 }],
      other: [{ row_num: 1, withdrawn_at: T1 }, { row_num: 3, withdrawn_at: T3 }],
    });
    return out;
  });

  parityTest('hasWithdrawnFenceClaim finds a claim only a v1-only withdrawal or purge covers', { methods: ['insertFactWithdrawal', 'hasWithdrawnFenceClaim'] }, async (engine) => {
    await seed(engine);
    const has = (claim: string, visibility: string | null, subject: string | null) => engine.hasWithdrawnFenceClaim(SRC, [{ claim, visibility }], subject);
    const out = {
      v1Purge: await has(DUP_SPACED, 'world', SLUG),
      v1PurgePlainForm: await has(DUP_PLAIN, 'world', SLUG),
      v1Withdrawal: await has(DUP_SPACED, 'private', SLUG),
      v1WithdrawalPlainForm: await has(DUP_PLAIN, 'private', SLUG),
      v1WithdrawalSpaced: await has(LIVE_SPACED, 'world', 'people/other-example'),
      plainOtherSubject: await has(LIVE_PLAIN, 'world', 'people/other-example'),
      v1AnyVisibility: await has(DUP_SPACED, null, null),
    };
    expect(out).toEqual({ v1Purge: true, v1PurgePlainForm: false, v1Withdrawal: true, v1WithdrawalPlainForm: false,
      v1WithdrawalSpaced: true, plainOtherSubject: false, v1AnyVisibility: true });
    return out;
  });
});
