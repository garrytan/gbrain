/**
 * The Rust arm must prove every member it serves, not just count outcomes.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: a served member that a parity case declares has at least one successful comparison on the Rust arm, or
 *    sits behind a documented unsupported option; a typed refusal excuses only the members the case actually called.
 * 2. Fails when: a case declares a served member and ends on an early refusal before calling it, nothing else compares
 *    it, or two cases swap their outcomes so every total stays the same but a different member loses its proof.
 * 3. Existing coverage: test/rust-arm-harness.test.ts feeds `checkRustArm` outcomes one at a time and the per-file
 *    tallies pin counts; neither says which member was compared.
 * 4. Seams: none. Fabricated case outcomes; no addon, no database.
 */
import { describe, expect, test } from 'bun:test';
import { checkRustArm, type RustCase, type RustTally } from './engine-parity/harness.ts';
import { methodsWithoutProof, skippedProofError, type CaseRecord } from './engine-parity/method-proof.ts';
import { rustMemberCapability, rustRefusal } from './engine-parity/rust-arm.ts';

// Two members the store serves, and one it never serves (raw SQL, so a lane that adds a capability does not move it).
const A = 'getPage';
const B = 'putPage';
const RAW = 'executeRaw';

function refusal(capability: string, member?: string): Error {
  return Object.assign(new Error(`refused: ${capability}`), {
    code: 'engine_capability_missing', reason: capability,
    ...(member === undefined ? {} : { detail: `member=${member} capability=${capability} outcome=none written=nothing` }),
  });
}

function freshTally(): RustTally { return { compared: 0, refused: 0, diverged: 0, cases: [] }; }

interface Fixture { name: string; methods: string[]; calls: string[]; requires?: 'raw_sql'; refuses?: boolean }

/** One case of the Rust arm, run through the real `checkRustArm`. */
async function runCase(f: Fixture, tally: RustTally): Promise<void> {
  const c: RustCase<string> = {
    name: f.name, opts: { methods: f.methods as never, requires: f.requires }, calls: new Set(f.calls), refusals: [],
    reference: { backend: 'pglite', value: 'ok' }, divergence: undefined,
    run: async () => { if (f.refuses) throw refusal(rustMemberCapability(RAW)!, RAW); return 'ok'; },
  };
  await checkRustArm(c, tally);
}

describe('the members the Rust arm proves', () => {
  test('the members the tests rely on are what they claim to be', () => {
    expect(rustRefusal(A)).toBeNull();
    expect(rustRefusal(B)).toBeNull();
    expect(rustRefusal(RAW)).toBe('raw_sql');
  });

  test('a refusal excuses only the members the case called: a declared refusing member that was never called does not excuse it', async () => {
    const tally = freshTally();
    // Declares the raw-SQL member but only ever calls a served one, then ends on a raw_sql refusal nothing it called can raise.
    await expect(runCase({ name: 'borrowed refusal', methods: [A, RAW], calls: [A], refuses: true }, tally)).rejects.toThrow();
    expect(tally.refused).toBe(0);
  });

  test('(a) a served member declared behind an early refusal is recorded as not compared and has no proof', async () => {
    const tally = freshTally();
    await runCase({ name: 'early refusal', methods: [A, RAW], calls: [RAW], refuses: true }, tally);
    expect(tally.cases).toEqual([expect.objectContaining({ name: 'early refusal', outcome: 'refused', notCompared: [A] })]);
    expect(methodsWithoutProof(tally.cases!)).toEqual([A]);
  });

  test('(a) the member is proven once another case compares it', async () => {
    const tally = freshTally();
    await runCase({ name: 'early refusal', methods: [A, RAW], calls: [RAW], refuses: true }, tally);
    await runCase({ name: 'plain read', methods: [A], calls: [A] }, tally);
    expect(methodsWithoutProof(tally.cases!)).toEqual([]);
  });

  test('(b) two cases that swap outcomes keep the same totals but lose the proof of a different member', async () => {
    const first = freshTally();
    await runCase({ name: 'x', methods: [A], calls: [A] }, first);
    await runCase({ name: 'y', methods: [B, RAW], calls: [RAW], refuses: true }, first);
    const swapped = freshTally();
    await runCase({ name: 'x', methods: [A, RAW], calls: [RAW], refuses: true }, swapped);
    await runCase({ name: 'y', methods: [B], calls: [B] }, swapped);
    const totals = (t: RustTally) => ({ compared: t.compared, refused: t.refused, diverged: t.diverged });
    expect(totals(first)).toEqual({ compared: 1, refused: 1, diverged: 0 });
    expect(totals(swapped)).toEqual(totals(first));
    expect(methodsWithoutProof(first.cases!)).toEqual([B]);
    expect(methodsWithoutProof(swapped.cases!)).toEqual([A]);
  });

  test('(c) a documented unsupported option next to a successful case passes', async () => {
    const tally = freshTally();
    await runCase({ name: 'supported input', methods: [A], calls: [A] }, tally);
    // The same member with an option the Rust engine does not store: it calls the member, then stops on the typed refusal.
    await runCase({ name: 'unsupported option', methods: [A, RAW], calls: [A, RAW], requires: 'raw_sql', refuses: true }, tally);
    expect(tally.cases).toEqual([
      expect.objectContaining({ outcome: 'equal', notCompared: [] }),
      expect.objectContaining({ outcome: 'refused', notCompared: [], refusedBy: expect.arrayContaining(['raw_sql']) }),
    ]);
    expect(methodsWithoutProof(tally.cases!)).toEqual([]);
  });

  test('(c) a refusal raised by another member is not proof for the served member the case called before it', async () => {
    const tally = freshTally();
    await runCase({ name: 'unsupported option', methods: [A, RAW], calls: [A, RAW], requires: 'raw_sql', refuses: true }, tally);
    expect(methodsWithoutProof(tally.cases!)).toEqual([A]);
  });

  test('the documented option does not excuse a member the case declared but never called', async () => {
    const tally = freshTally();
    await runCase({ name: 'unsupported option', methods: [A, B, RAW], calls: [A, RAW], requires: 'raw_sql', refuses: true }, tally);
    expect(methodsWithoutProof(tally.cases!)).toEqual([A, B]);
  });

  test('an expected-divergence case counts as compared', () => {
    const cases: CaseRecord[] = [{ name: 'd', outcome: 'diverged', declared: [A], called: [A], notCompared: [] }];
    expect(methodsWithoutProof(cases)).toEqual([]);
  });

  test('members the store does not serve need no proof', () => {
    const cases: CaseRecord[] = [{ name: 'raw', outcome: 'refused', declared: [RAW], called: [RAW], notCompared: [], refusedBy: [rustMemberCapability(RAW)!] }];
    expect(methodsWithoutProof(cases)).toEqual([]);
  });
});

describe('a run in which the per-member proof was skipped', () => {
  const required = { GBRAIN_TEST_RUST_ADDON_REQUIRED: '1' };
  const bun = ['bun', 'test', 'test/engine-parity/x.test.ts'];

  test('fails when the addon is required, not every case reached the Rust arm, and no filter says why', () => {
    expect(skippedProofError('x.test.ts', 3, 5, required, bun)).toContain('3 of 5');
  });

  test('passes when every case reached the Rust arm, a -t filter was given, or the addon is optional', () => {
    expect(skippedProofError('x.test.ts', 5, 5, required, bun)).toBeNull();
    expect(skippedProofError('x.test.ts', 3, 5, required, [...bun, '-t', 'one case'])).toBeNull();
    expect(skippedProofError('x.test.ts', 3, 5, required, [...bun, '--test-name-pattern=one'])).toBeNull();
    expect(skippedProofError('x.test.ts', 3, 5, {}, bun)).toBeNull();
    expect(skippedProofError('x.test.ts', 3, 5, { GBRAIN_TEST_RUST_ADDON_REQUIRED: '0' }, bun)).toBeNull();
  });
});

describe('a filtered run says so with GBRAIN_TEST_RUST_FILTERED, not through argv', () => {
  const required = { GBRAIN_TEST_RUST_ADDON_REQUIRED: '1' };

  test('NEGATIVE: with the addon required and not every case reached, the run fails unless it says it is filtered', () => {
    expect((skippedProofError as (...a: unknown[]) => string | null)('x.test.ts', 3, 5, required)).toContain('3 of 5');
    expect((skippedProofError as (...a: unknown[]) => string | null)('x.test.ts', 3, 5, { ...required, GBRAIN_TEST_RUST_FILTERED: '0' })).toContain('3 of 5');
  });

  test('a run that says it is filtered passes, and so does one that reached every case or does not require the addon', () => {
    const call = skippedProofError as (...a: unknown[]) => string | null;
    expect(call('x.test.ts', 3, 5, { ...required, GBRAIN_TEST_RUST_FILTERED: '1' })).toBeNull();
    expect(call('x.test.ts', 5, 5, required)).toBeNull();
    expect(call('x.test.ts', 3, 5, {})).toBeNull();
  });

  test('NEGATIVE: the command line no longer excuses a skipped proof', () => {
    expect((skippedProofError as (...a: unknown[]) => string | null)('x.test.ts', 3, 5, required, ['bun', 'test', '-t', 'one'])).toContain('3 of 5');
  });
});
