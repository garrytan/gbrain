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
import { checkRustArm, recordingEngine, type RustCase, type RustTally } from './engine-parity/harness.ts';
import { methodProof, type CaseRecord } from './engine-parity/method-proof.ts';
import { rustMemberCapability, rustRefusal } from './engine-parity/rust-arm.ts';

// Two members the store serves, and one it never serves.
const A = 'getPage';
const B = 'putPage';
const RAW = 'executeRaw';

/** The typed refusal as the Rust engine raises it: the member and capability sit in `detail` (src/core/rust-engine/errors.ts). */
const refusal = (capability: string, member?: string, what?: string): Error => Object.assign(new Error(`refused: ${capability}`), {
  code: 'engine_capability_missing', reason: capability,
  ...(member === undefined ? {} : { detail: `member=${member}${what ? ` (${what})` : ''} capability=${capability} outcome=none written=nothing` }),
});
const freshTally = (): RustTally => ({ compared: 0, refused: 0, diverged: 0, cases: [] });

/** A refusal as a recorded engine call raises it: the call records it and its origin, and is not added to the case's own `calls`. */
function raising(member: string, error: Error): { refusals: unknown[]; run: () => Promise<never> } {
  const refusals: unknown[] = [];
  const engine = recordingEngine({ [member]: async () => { throw error; } } as never, new Set(), refusals) as unknown as Record<string, () => Promise<never>>;
  return { refusals, run: () => engine[member]!() };
}

async function runCase(name: string, methods: string[], calls: string[], refuses: boolean, tally: RustTally): Promise<void> {
  const raised = refuses ? raising(RAW, refusal(rustMemberCapability(RAW)!, RAW)) : null;
  const c: RustCase<string> = {
    name, opts: { methods: methods as never }, calls: new Set(calls), refusals: raised?.refusals ?? [],
    reference: { backend: 'pglite', value: 'ok' }, divergence: undefined,
    run: async () => (raised ? raised.run() : 'ok'),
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

  test('NEGATIVE: a served member called in a case that another member refused gets no credit and no refusal', async () => {
    const tally = freshTally();
    await runCase('read then raw sql', [A, RAW], [A, RAW], true, tally);
    const proof = methodProof(tally.cases!);
    expect(proof.credited).toEqual([]);
    expect(proof.refused).toEqual([]);
    expect(proof.unproven).toEqual([A]);
  });

  test('NEGATIVE: releaseCycleLock is served; a case that only refuses at readCycleLocks (the same capability) proves nothing', async () => {
    // test/engine-parity/cycle-locks.test.ts "release deletes the row only for the holder": the release calls come first, then
    // `holderOf` reads the locks, which the Rust engine refuses. Both members belong to the minion_queue capability, so the
    // capability alone cannot tell the served member from the one that refused.
    expect(rustRefusal('releaseCycleLock')).toBeNull();
    expect(rustRefusal('readCycleLocks')).toBe('minion_queue');
    const tally = freshTally();
    const raised = raising('readCycleLocks', refusal('minion_queue', 'readCycleLocks'));
    await checkRustArm({
      name: 'release', opts: { methods: ['acquireCycleLock', 'releaseCycleLock', 'readCycleLocks'] as never },
      calls: new Set(['acquireCycleLock', 'releaseCycleLock', 'readCycleLocks']), refusals: raised.refusals,
      reference: { backend: 'pglite', value: 'ok' }, divergence: undefined,
      run: raised.run,
    } satisfies RustCase<string>, tally);
    const proof = methodProof(tally.cases!);
    expect(proof.credited).toEqual([]);
    expect(proof.refused).toEqual([]);
    expect(proof.unproven).toEqual(['acquireCycleLock', 'releaseCycleLock']);
  });

  test('a served member that itself refused one listed option is refused, never credited', async () => {
    const tally = freshTally();
    const raised = raising(A, refusal(rustMemberCapability(A)!, A, 'option filter'));
    await checkRustArm({
      name: 'declined option', opts: { methods: [A] as never, declines: [{ member: A, option: 'filter' }] } as never,
      calls: new Set([A]), refusals: raised.refusals,
      reference: { backend: 'pglite', value: 'ok' }, divergence: undefined,
      run: raised.run,
    } satisfies RustCase<string>, tally);
    expect(methodProof(tally.cases!)).toEqual({ credited: [], refused: [A], unproven: [] });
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
