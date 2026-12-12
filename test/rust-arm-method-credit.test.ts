/**
 * A served member earns Rust-arm credit only when a case calls it and the case's Rust result is compared and agrees.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the per-member proof of test/engine-parity/method-proof.ts counts a member as compared only when a case
 *    really called it, and counts a member called in a case that ended on a typed refusal as refused, never as passed.
 * 2. Fails when: a member a case declares but never calls gets credit, or a member called in a case that ended on a
 *    refusal gets credit.
 * 3. Existing coverage: test/rust-arm-method-proof.test.ts covers which members a file leaves unproven.
 * 4. Seams: none. Fabricated case outcomes run through the real `checkRustArm`; no addon, no database.
 */
import { describe, expect, test } from 'bun:test';
import { checkRustArm, type RustCase, type RustTally } from './engine-parity/harness.ts';
import { methodProof, type CaseRecord } from './engine-parity/method-proof.ts';
import { rustMemberCapability } from './engine-parity/rust-arm.ts';

// Two members the store serves, and one it never serves.
const A = 'getPage';
const B = 'putPage';
const RAW = 'executeRaw';

const refusal = (capability: string): Error => Object.assign(new Error(`refused: ${capability}`), { code: 'engine_capability_missing', reason: capability });
const freshTally = (): RustTally => ({ compared: 0, refused: 0, diverged: 0, cases: [] });

async function runCase(name: string, methods: string[], calls: string[], refuses: boolean, tally: RustTally): Promise<void> {
  const c: RustCase<string> = {
    name, opts: { methods: methods as never }, calls: new Set(calls), refusals: [],
    reference: { backend: 'pglite', value: 'ok' }, divergence: undefined,
    run: async () => { if (refuses) throw refusal(rustMemberCapability(RAW)!); return 'ok'; },
  };
  await checkRustArm(c, tally);
}

describe('which served members the Rust arm credits', () => {
  test('a case that calls a member and agrees credits it', async () => {
    const tally = freshTally();
    await runCase('plain read', [A], [A], false, tally);
    expect(methodProof(tally.cases!)).toEqual({ credited: [A], refused: [], unproven: [] });
  });

  test('NEGATIVE: a member a case declares but never calls gets no credit', () => {
    // The case agreed with the reference, but only ever called `getPage`; `putPage` is in its declaration and nothing else.
    const cases: CaseRecord[] = [{ name: 'declares two, calls one', outcome: 'equal', declared: [A, B], called: [A], notCompared: [B] }];
    const proof = methodProof(cases);
    expect(proof.credited).toEqual([A]);
    expect(proof.unproven).toEqual([B]);
  });

  test('NEGATIVE: a member declared in a case that ended on a typed refusal before calling it gets no credit', async () => {
    const tally = freshTally();
    await runCase('raw sql first', [A, RAW], [RAW], true, tally);
    const proof = methodProof(tally.cases!);
    expect(proof.credited).toEqual([]);
    expect(proof.unproven).toEqual([A]);
  });

  test('NEGATIVE: a member called in a case that ended on a typed refusal is refused, never credited', async () => {
    const tally = freshTally();
    await runCase('read then raw sql', [A, RAW], [A, RAW], true, tally);
    const proof = methodProof(tally.cases!);
    expect(proof.credited).toEqual([]);
    expect(proof.refused).toEqual([A]);
  });

  test('NEGATIVE: a refusal that no capability names excuses nothing', () => {
    const cases: CaseRecord[] = [{ name: 'unnamed', outcome: 'refused', declared: [A], called: [A], notCompared: [], refusedBy: [] }];
    expect(methodProof(cases)).toEqual({ credited: [], refused: [], unproven: [A] });
  });

  test('a member refused in one case and compared in another is credited', async () => {
    const tally = freshTally();
    await runCase('read then raw sql', [A, RAW], [A, RAW], true, tally);
    await runCase('plain read', [A], [A], false, tally);
    expect(methodProof(tally.cases!)).toEqual({ credited: [A], refused: [], unproven: [] });
  });
});
